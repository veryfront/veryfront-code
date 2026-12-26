import {
  mergeUsage,
  parseFinalSseChunk,
  parseSseChunk,
  ProviderStreamProtocolError,
  readGatewayBillingMode,
  readGatewayUsageCosts,
  readRecord,
  type RuntimeUsage,
  StreamFragmentBuffer,
  stringifyJsonValue,
} from "veryfront/internal/provider/shared";
import {
  createGoogleToolCallCorrelationRegistry,
  GOOGLE_CODE_EXECUTION_TOOL_NAME,
  googleCodeExecutionInput,
  googleCodeExecutionOutput,
  readGoogleCodeExecutionResult,
  readGoogleExecutableCode,
  readGooglePartDataField,
} from "./google-content-parts.ts";
import { mergeGoogleGroundingMetadata } from "./google-grounding-metadata.ts";
import {
  createGoogleProviderMetadata,
  MAX_GOOGLE_PROVIDER_METADATA_BYTES,
  readGoogleThoughtSignature,
} from "./google-thought-signatures.ts";

export const MAX_GOOGLE_SSE_CHUNK_BYTES = 8 * 1024 * 1024;
export const MAX_GOOGLE_SSE_BUFFER_CODE_UNITS = 8 * 1024 * 1024;
export const MAX_GOOGLE_RETAINED_STATE_BYTES = MAX_GOOGLE_PROVIDER_METADATA_BYTES;
export const MAX_GOOGLE_RETAINED_STATE_ITEMS = 8_192;
const GOOGLE_RETAINED_STATE_ENCODER = new TextEncoder();

const GOOGLE_CONTENT_FILTER_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "ESCALATION",
]);

export function normalizeGoogleFinishReason(
  raw: unknown,
): string | { unified: string; raw: string } | null {
  if (typeof raw !== "string") {
    return null;
  }

  switch (raw) {
    case "STOP":
      return { unified: "stop", raw };
    case "MAX_TOKENS":
      return { unified: "length", raw };
    default:
      if (GOOGLE_CONTENT_FILTER_FINISH_REASONS.has(raw)) {
        return { unified: "content-filter", raw };
      }
      return raw.toLowerCase();
  }
}

const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;

function readOwnGoogleUsageField(
  record: unknown,
  key: string,
): unknown {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const descriptor = ObjectGetOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && ObjectHasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

export function extractGoogleUsage(payload: unknown): RuntimeUsage | undefined {
  const usage = readOwnGoogleUsageField(payload, "usageMetadata");
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return undefined;
  }

  const readTokenCount = (value: unknown): number | undefined =>
    typeof value === "number" &&
      Number.isFinite(value) &&
      Number.isSafeInteger(value) &&
      value >= 0
      ? value
      : undefined;
  const inputTokens = readTokenCount(readOwnGoogleUsageField(usage, "promptTokenCount"));
  const outputTokens = readTokenCount(readOwnGoogleUsageField(usage, "candidatesTokenCount"));
  const totalTokens = readTokenCount(readOwnGoogleUsageField(usage, "totalTokenCount"));
  const cacheReadInputTokens = readTokenCount(
    readOwnGoogleUsageField(usage, "cachedContentTokenCount"),
  );
  const reasoningTokens = readTokenCount(readOwnGoogleUsageField(usage, "thoughtsTokenCount"));
  const veryfront = readOwnGoogleUsageField(usage, "veryfront");
  const billingMode = readGatewayBillingMode(readOwnGoogleUsageField(veryfront, "billing_mode"));
  const costSource = readOwnGoogleUsageField(veryfront, "cost_source");
  const usageCaptureStatus = readOwnGoogleUsageField(veryfront, "usage_capture_status");
  const billableInputTokens = readTokenCount(
    readOwnGoogleUsageField(veryfront, "billable_input_tokens"),
  );
  const billableOutputTokens = readTokenCount(
    readOwnGoogleUsageField(veryfront, "billable_output_tokens"),
  );
  const normalized: RuntimeUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...readGatewayUsageCosts({ cost_credits: readOwnGoogleUsageField(veryfront, "cost_credits") }),
    ...(billingMode !== undefined ? { billingMode } : {}),
    ...(costSource === "gateway" || costSource === "missing" || costSource === "partial"
      ? { costSource }
      : {}),
    ...(usageCaptureStatus === "complete" || usageCaptureStatus === "partial" ||
        usageCaptureStatus === "missing"
      ? { usageCaptureStatus }
      : {}),
    ...(billableInputTokens !== undefined ? { billableInputTokens } : {}),
    ...(billableOutputTokens !== undefined ? { billableOutputTokens } : {}),
  };

  return Object.values(normalized).some((value) => value !== undefined) ? normalized : undefined;
}

export function extractFirstGoogleCandidate(payload: unknown): Record<string, unknown> | undefined {
  const record = readRecord(payload);
  const candidates = record?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return undefined;
  }

  return readRecord(candidates[0]);
}

export function extractGoogleCandidateParts(payload: unknown): Array<Record<string, unknown>> {
  const candidate = extractFirstGoogleCandidate(payload);
  const content = readRecord(candidate?.content);
  const parts = content?.parts;
  if (!Array.isArray(parts)) {
    return [];
  }

  return parts.flatMap((part) => {
    const record = readRecord(part);
    return record ? [record] : [];
  });
}

type GoogleStreamContext = {
  providerLabel?: string;
};

function invalidGoogleStream(
  context: GoogleStreamContext,
  issue: string,
): ProviderStreamProtocolError {
  return new ProviderStreamProtocolError({
    provider: "google",
    status: 200,
    message: `${
      context.providerLabel ?? "google"
    } request failed: invalid successful stream (${issue})`,
    retryable: false,
  });
}

function mergeGoogleUsage(
  current: RuntimeUsage | undefined,
  payload: unknown,
): RuntimeUsage | undefined {
  const merged = mergeUsage(current, extractGoogleUsage(payload));
  return merged && Object.keys(merged).length > 0 ? merged : undefined;
}

function isContentFilterFinishReason(
  value: string | { unified: string; raw: string } | null,
): boolean {
  return typeof value === "object" && value?.unified === "content-filter";
}

export async function* streamGoogleCompatibleParts(
  stream: ReadableStream<Uint8Array>,
  context: GoogleStreamContext = {},
): AsyncIterable<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  const seenToolCalls = new Map<
    string,
    {
      callShape: string;
      rawPartIndex: number;
      thoughtSignature?: string;
    }
  >();
  const seenCodeExecutions = new Map<
    string,
    {
      callShape: string;
      rawPartIndex: number;
      thoughtSignature?: string;
    }
  >();
  const seenCodeExecutionResults = new Map<
    string,
    {
      resultShape: string;
      rawPartIndex: number;
      thoughtSignature?: string;
    }
  >();
  type AnonymousCodeExecutionReplay = {
    callShape: string;
    rawPartIndex: number;
    thoughtSignature?: string;
    settled: boolean;
  };
  const seenAnonymousCodeExecutions = new Map<number, AnonymousCodeExecutionReplay>();
  const seenAnonymousCodeExecutionResults = new Map<
    number,
    {
      resultShape: string;
      rawPartIndex: number;
      thoughtSignature?: string;
    }
  >();
  const pendingAnonymousCodeExecutions: AnonymousCodeExecutionReplay[] = [];
  const toolCallScope = crypto.randomUUID();
  const toolCallRegistry = createGoogleToolCallCorrelationRegistry(toolCallScope);
  const rawAssistantParts: Array<Record<string, unknown>> = [];
  // Original stream position of each retained part. Fallback tool-call IDs and
  // replay derive from these, so merging text chunks never changes an ID.
  const rawAssistantPartPositions: number[] = [];
  let nextRawPartPosition = 0;
  // Adjacent unsigned text chunks share one raw part, so replay state grows
  // with content rather than with how finely Gemini chunked the stream.
  const rawTextRuns: Array<{
    index: number;
    part: Record<string, unknown>;
    text: StreamFragmentBuffer;
  }> = [];
  let retainedStateBytes = 0;
  let retainedStateItems = 0;
  let reasoningId: string | null = null;
  let reasoningSignature: string | undefined;
  let reasoningIndex = 0;
  let finishReason: string | { unified: string; raw: string } | null = null;
  let usage: RuntimeUsage | undefined;
  let groundingMetadata: Record<string, unknown> | undefined;
  let sawCandidateEnvelope = false;
  let sawOutput = false;
  let sawFinishReason = false;
  let sawDone = false;

  const reserveRetainedItem = (issue: string): void => {
    if (retainedStateItems >= MAX_GOOGLE_RETAINED_STATE_ITEMS) {
      throw invalidGoogleStream(
        context,
        `retained state exceeded ${MAX_GOOGLE_RETAINED_STATE_ITEMS} items (${issue})`,
      );
    }
    retainedStateItems++;
  };

  const reserveRetainedBytes = (value: string, issue: string): void => {
    const bytes = GOOGLE_RETAINED_STATE_ENCODER.encode(value).byteLength;
    if (bytes > MAX_GOOGLE_RETAINED_STATE_BYTES - retainedStateBytes) {
      throw invalidGoogleStream(
        context,
        `retained state exceeded ${MAX_GOOGLE_RETAINED_STATE_BYTES} UTF-8 bytes (${issue})`,
      );
    }
    retainedStateBytes += bytes;
  };

  const retainRawAssistantPart = (part: Record<string, unknown>): number => {
    let serialized: string;
    try {
      serialized = stringifyJsonValue(part);
    } catch {
      throw invalidGoogleStream(context, "candidate part could not be retained safely");
    }
    reserveRetainedItem("raw candidate part");
    reserveRetainedBytes(serialized, "raw candidate part");
    rawAssistantPartPositions.push(nextRawPartPosition++);
    return rawAssistantParts.push(part) - 1;
  };

  const isMergeableTextPart = (part: Record<string, unknown>): boolean =>
    typeof part.text === "string" &&
    Object.keys(part).every((key) => key === "text" || key === "thought");

  const retainRawTextPart = (part: Record<string, unknown>, text: string): void => {
    const run = rawTextRuns.at(-1);
    if (
      run !== undefined &&
      run.index === rawAssistantParts.length - 1 &&
      run.part.thought === part.thought &&
      isMergeableTextPart(part)
    ) {
      // Empty chunks advance no byte budget, so they count as items.
      if (text.length === 0) reserveRetainedItem("empty candidate text part");
      // Charge the escaped form, as retainRawAssistantPart does for a whole part.
      reserveRetainedBytes(JSON.stringify(text).slice(1, -1), "raw candidate part");
      run.text.append(text);
      nextRawPartPosition++;
      return;
    }
    const index = retainRawAssistantPart(part);
    if (isMergeableTextPart(part)) {
      rawTextRuns.push({ index, part, text: new StreamFragmentBuffer(text) });
    }
  };

  const reserveCorrelation = (issue: string, ...values: string[]): void => {
    reserveRetainedItem(issue);
    for (const value of values) reserveRetainedBytes(value, issue);
  };

  const mergeReplaySignature = (
    prior: { rawPartIndex: number; thoughtSignature?: string },
    thoughtSignature: string | undefined,
    changedIssue: string,
  ): void => {
    if (
      thoughtSignature !== undefined &&
      prior.thoughtSignature !== undefined &&
      thoughtSignature !== prior.thoughtSignature
    ) {
      throw invalidGoogleStream(context, changedIssue);
    }
    if (thoughtSignature !== undefined && prior.thoughtSignature === undefined) {
      const previousRawPart = rawAssistantParts[prior.rawPartIndex];
      if (!previousRawPart) {
        throw invalidGoogleStream(context, "candidate replay history was inconsistent");
      }
      reserveRetainedBytes(thoughtSignature, "replayed thought signature");
      previousRawPart.thoughtSignature = thoughtSignature;
      prior.thoughtSignature = thoughtSignature;
    }
  };

  function* processEvent(event: unknown | "[DONE]"): Generator<unknown> {
    if (event === "[DONE]") {
      if (sawDone) {
        throw invalidGoogleStream(context, "stream contained duplicate [DONE] markers");
      }
      sawDone = true;
      return;
    }
    if (sawDone) {
      throw invalidGoogleStream(context, "event appeared after [DONE]");
    }
    const record = readRecord(event);
    if (!record) {
      throw invalidGoogleStream(context, "event was not an object");
    }
    const usageRecord = readRecord(record.usageMetadata);
    usage = mergeGoogleUsage(usage, record);

    const promptFeedback = readRecord(record.promptFeedback);
    const promptBlockReason = promptFeedback?.blockReason;
    if (
      promptBlockReason !== undefined &&
      (typeof promptBlockReason !== "string" || promptBlockReason.length === 0)
    ) {
      throw invalidGoogleStream(context, "prompt block reason was malformed");
    }
    if (typeof promptBlockReason === "string") {
      if (sawFinishReason || sawDone) {
        throw invalidGoogleStream(context, "stream contained duplicate terminal reasons");
      }
      finishReason = { unified: "content-filter", raw: promptBlockReason };
      sawCandidateEnvelope = true;
      sawFinishReason = true;
    }

    if (record.candidates === undefined) {
      if (!usageRecord && typeof promptBlockReason !== "string") {
        throw invalidGoogleStream(context, "event had neither candidates nor usage");
      }
      return;
    }
    if (!Array.isArray(record.candidates)) {
      throw invalidGoogleStream(context, "candidates was not an array");
    }
    if (record.candidates.length === 0) {
      if (!usageRecord && typeof promptBlockReason !== "string") {
        throw invalidGoogleStream(context, "empty candidates event had no usage or block reason");
      }
      return;
    }
    if (record.candidates.length !== 1) {
      throw invalidGoogleStream(context, "event contained multiple candidates");
    }
    if (typeof promptBlockReason === "string") {
      throw invalidGoogleStream(context, "blocked event also contained a candidate");
    }
    const candidate = readRecord(record.candidates[0]);
    if (!candidate) {
      throw invalidGoogleStream(context, "first candidate was not an object");
    }
    if (sawFinishReason || sawDone) {
      const issue = typeof candidate.finishReason === "string"
        ? "stream contained duplicate terminal reasons"
        : "candidate appeared after a terminal marker";
      throw invalidGoogleStream(context, issue);
    }
    sawCandidateEnvelope = true;
    if (candidate.groundingMetadata !== undefined) {
      try {
        groundingMetadata = mergeGoogleGroundingMetadata(
          groundingMetadata,
          candidate.groundingMetadata,
        );
      } catch {
        throw invalidGoogleStream(context, "candidate grounding metadata was malformed");
      }
    }
    if (
      candidate.finishReason !== undefined &&
      (typeof candidate.finishReason !== "string" || candidate.finishReason.length === 0)
    ) {
      throw invalidGoogleStream(context, "candidate finish reason was malformed");
    }
    const candidateFinishReason = typeof candidate.finishReason === "string"
      ? candidate.finishReason
      : undefined;

    let parts: unknown[] = [];
    if (candidate.content !== undefined) {
      const content = readRecord(candidate.content);
      if (!content) {
        throw invalidGoogleStream(context, "candidate content was not an object");
      }
      if (content.parts !== undefined && !Array.isArray(content.parts)) {
        throw invalidGoogleStream(context, "candidate content parts was not an array");
      }
      parts = Array.isArray(content.parts) ? content.parts : [];
    } else if (candidateFinishReason === undefined) {
      throw invalidGoogleStream(context, "candidate had neither content nor a finish reason");
    }

    for (const [candidatePartIndex, rawPart] of parts.entries()) {
      const part = readRecord(rawPart);
      if (!part) {
        throw invalidGoogleStream(context, "candidate content part was not an object");
      }
      if (part.thought !== undefined && typeof part.thought !== "boolean") {
        throw invalidGoogleStream(context, "candidate thought marker was malformed");
      }
      let thoughtSignature: string | undefined;
      try {
        thoughtSignature = readGoogleThoughtSignature(part);
      } catch {
        throw invalidGoogleStream(context, "candidate thought signature was malformed");
      }
      let dataField: ReturnType<typeof readGooglePartDataField>;
      try {
        dataField = readGooglePartDataField(part);
      } catch (error) {
        const issue = error instanceof Error &&
            (error.message.includes("unsupported") || error.message.includes("unknown"))
          ? "candidate part contained an unsupported data field"
          : "candidate part contained multiple data fields";
        throw invalidGoogleStream(context, issue);
      }

      const partText = dataField === "text" && typeof part.text === "string"
        ? part.text
        : undefined;
      if (dataField === "text" && partText === undefined) {
        throw invalidGoogleStream(context, "candidate text part was malformed");
      }
      if (partText !== undefined) {
        retainRawTextPart(part, partText);
      }

      if (partText !== undefined && part.thought === true) {
        if (
          reasoningId &&
          thoughtSignature !== undefined &&
          reasoningSignature !== undefined &&
          thoughtSignature !== reasoningSignature
        ) {
          yield {
            type: "reasoning-end",
            id: reasoningId,
            signature: reasoningSignature,
          };
          reasoningId = null;
          reasoningSignature = undefined;
        }
        if (!reasoningId && (partText.length > 0 || thoughtSignature !== undefined)) {
          reasoningId = `reasoning-${reasoningIndex++}`;
          yield { type: "reasoning-start", id: reasoningId };
        }
        if (thoughtSignature !== undefined) {
          reasoningSignature = thoughtSignature;
        }
        if (reasoningId) {
          sawOutput = true;
          if (partText.length > 0) {
            yield {
              type: "reasoning-delta",
              id: reasoningId,
              delta: partText,
            };
          }
        }
        continue;
      }

      if (reasoningId) {
        yield {
          type: "reasoning-end",
          id: reasoningId,
          ...(reasoningSignature !== undefined ? { signature: reasoningSignature } : {}),
        };
        reasoningId = null;
        reasoningSignature = undefined;
      }

      if (partText !== undefined) {
        if (partText.length > 0) {
          sawOutput = true;
          yield { type: "text-delta", delta: partText };
        }
        continue;
      }

      if (dataField === "functionCall") {
        const functionCall = readRecord(part.functionCall);
        if (
          !functionCall ||
          typeof functionCall.name !== "string" ||
          functionCall.name.length === 0
        ) {
          throw invalidGoogleStream(context, "candidate function call was malformed");
        }
        if (
          functionCall.id !== undefined &&
          (typeof functionCall.id !== "string" || functionCall.id.length === 0)
        ) {
          throw invalidGoogleStream(context, "candidate function call id was malformed");
        }
        // Gemini omits `args` entirely for zero-parameter tool calls.
        const functionCallArgs = functionCall.args === undefined
          ? {}
          : readRecord(functionCall.args);
        if (!functionCallArgs) {
          throw invalidGoogleStream(
            context,
            "candidate function call arguments were not an object",
          );
        }

        let serializedInput: string;
        try {
          serializedInput = stringifyJsonValue(functionCallArgs);
        } catch {
          throw invalidGoogleStream(context, "candidate function call arguments were malformed");
        }
        const providerId = typeof functionCall.id === "string" ? functionCall.id : undefined;
        const rawPartIndex = rawAssistantParts.length;
        // Without a provider ID, each complete call is a distinct stream part.
        // Candidate-part indices restart in every envelope and are not call IDs.
        const deduplicationKey = providerId === undefined
          ? `anonymous:${nextRawPartPosition}`
          : `provider:${providerId}`;
        const callShape = `${functionCall.name}\u0000${serializedInput}`;
        const previousToolCall = seenToolCalls.get(deduplicationKey);
        if (previousToolCall !== undefined) {
          if (previousToolCall.callShape !== callShape) {
            throw invalidGoogleStream(context, "candidate function call changed after emission");
          }
          mergeReplaySignature(
            previousToolCall,
            thoughtSignature,
            "candidate function call thought signature changed after emission",
          );
          continue;
        }

        let toolCallId: string;
        try {
          toolCallId = toolCallRegistry.registerFunctionCall(nextRawPartPosition, providerId);
        } catch {
          throw invalidGoogleStream(context, "candidate tool call id was duplicated");
        }
        retainRawAssistantPart(part);
        reserveCorrelation(
          "function-call correlation",
          deduplicationKey,
          callShape,
          ...(thoughtSignature === undefined ? [] : [thoughtSignature]),
        );
        seenToolCalls.set(deduplicationKey, {
          callShape,
          rawPartIndex,
          ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
        });

        sawOutput = true;
        yield {
          type: "tool-input-start",
          id: toolCallId,
          toolName: functionCall.name,
        };
        yield {
          type: "tool-input-delta",
          id: toolCallId,
          delta: serializedInput,
        };
        yield {
          type: "tool-call",
          toolCallId,
          toolName: functionCall.name,
          input: serializedInput,
        };
        continue;
      }

      if (dataField === "executableCode") {
        let executableCode: ReturnType<typeof readGoogleExecutableCode>;
        try {
          executableCode = readGoogleExecutableCode(part.executableCode);
        } catch {
          throw invalidGoogleStream(context, "candidate executable code was malformed");
        }
        const serializedInput = stringifyJsonValue(googleCodeExecutionInput(executableCode));
        const callShape = serializedInput;
        let toolCallId: string;

        if (executableCode.providerId !== undefined) {
          const prior = seenCodeExecutions.get(executableCode.providerId);
          if (prior) {
            if (prior.callShape !== callShape) {
              throw invalidGoogleStream(
                context,
                "candidate executable code changed after emission",
              );
            }
            mergeReplaySignature(
              prior,
              thoughtSignature,
              "candidate executable code thought signature changed after emission",
            );
            continue;
          }
          try {
            toolCallId = toolCallRegistry.registerCodeExecution(
              executableCode.providerId,
            );
          } catch {
            throw invalidGoogleStream(context, "candidate executable code id was duplicated");
          }
        } else {
          const prior = seenAnonymousCodeExecutions.get(candidatePartIndex);
          if (prior) {
            if (prior.callShape === callShape) {
              mergeReplaySignature(
                prior,
                thoughtSignature,
                "candidate executable code thought signature changed after emission",
              );
              continue;
            }
            if (!prior.settled) {
              throw invalidGoogleStream(
                context,
                "candidate executable code changed after emission",
              );
            }
          }
          try {
            toolCallId = toolCallRegistry.registerCodeExecution(undefined);
          } catch {
            throw invalidGoogleStream(context, "candidate executable code id was duplicated");
          }
        }

        const rawPartIndex = retainRawAssistantPart(part);
        reserveCorrelation(
          "code-execution correlation",
          callShape,
          ...(executableCode.providerId === undefined ? [] : [executableCode.providerId]),
          ...(thoughtSignature === undefined ? [] : [thoughtSignature]),
        );
        const pending = {
          callShape,
          rawPartIndex,
          ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
          settled: false,
        };
        if (executableCode.providerId === undefined) {
          seenAnonymousCodeExecutions.set(candidatePartIndex, pending);
          pendingAnonymousCodeExecutions.push(pending);
        } else {
          seenCodeExecutions.set(executableCode.providerId, pending);
        }

        sawOutput = true;
        yield {
          type: "tool-input-start",
          id: toolCallId,
          toolName: GOOGLE_CODE_EXECUTION_TOOL_NAME,
          providerExecuted: true,
        };
        yield {
          type: "tool-input-delta",
          id: toolCallId,
          delta: serializedInput,
        };
        yield {
          type: "tool-call",
          toolCallId,
          toolName: GOOGLE_CODE_EXECUTION_TOOL_NAME,
          input: serializedInput,
          providerExecuted: true,
        };
        continue;
      }

      let result: ReturnType<typeof readGoogleCodeExecutionResult>;
      try {
        result = readGoogleCodeExecutionResult(part.codeExecutionResult);
      } catch {
        throw invalidGoogleStream(context, "candidate code execution result was malformed");
      }
      const resultValue = googleCodeExecutionOutput(result);
      const resultShape = stringifyJsonValue(resultValue);
      let toolCallId: string;

      if (result.providerId !== undefined) {
        const priorResult = seenCodeExecutionResults.get(result.providerId);
        if (priorResult) {
          if (priorResult.resultShape !== resultShape) {
            throw invalidGoogleStream(
              context,
              "candidate code execution result changed after emission",
            );
          }
          mergeReplaySignature(
            priorResult,
            thoughtSignature,
            "candidate code execution result thought signature changed after emission",
          );
          continue;
        }
        try {
          toolCallId = toolCallRegistry.resolveCodeExecutionResult(result.providerId);
        } catch {
          throw invalidGoogleStream(
            context,
            "candidate code execution result did not match executable code",
          );
        }
      } else {
        const pendingExecution = pendingAnonymousCodeExecutions[0];
        if (!pendingExecution) {
          const priorResult = seenAnonymousCodeExecutionResults.get(candidatePartIndex);
          if (priorResult) {
            if (priorResult.resultShape !== resultShape) {
              throw invalidGoogleStream(
                context,
                "candidate code execution result changed after emission",
              );
            }
            mergeReplaySignature(
              priorResult,
              thoughtSignature,
              "candidate code execution result thought signature changed after emission",
            );
            continue;
          }
          throw invalidGoogleStream(
            context,
            "candidate code execution result did not match executable code",
          );
        }
        try {
          toolCallId = toolCallRegistry.resolveCodeExecutionResult(undefined);
        } catch {
          throw invalidGoogleStream(
            context,
            "candidate code execution result did not match executable code",
          );
        }
        pendingExecution.settled = true;
        pendingAnonymousCodeExecutions.shift();
      }

      const rawPartIndex = retainRawAssistantPart(part);
      if (result.providerId !== undefined) {
        reserveCorrelation(
          "code-result correlation",
          result.providerId,
          resultShape,
          ...(thoughtSignature === undefined ? [] : [thoughtSignature]),
        );
        seenCodeExecutionResults.set(result.providerId, {
          resultShape,
          rawPartIndex,
          ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
        });
      } else {
        const deduplicationKey = `anonymous-${candidatePartIndex}`;
        reserveCorrelation(
          "code-result correlation",
          deduplicationKey,
          resultShape,
          ...(thoughtSignature === undefined ? [] : [thoughtSignature]),
        );
        seenAnonymousCodeExecutionResults.set(candidatePartIndex, {
          resultShape,
          rawPartIndex,
          ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
        });
      }
      sawOutput = true;
      yield result.isError
        ? {
          type: "tool-error",
          toolCallId,
          toolName: GOOGLE_CODE_EXECUTION_TOOL_NAME,
          error: resultValue,
          isError: true,
          providerExecuted: true,
        }
        : {
          type: "tool-result",
          toolCallId,
          toolName: GOOGLE_CODE_EXECUTION_TOOL_NAME,
          result: resultValue,
          providerExecuted: true,
        };
    }

    if (candidateFinishReason !== undefined) {
      if (sawFinishReason) {
        throw invalidGoogleStream(context, "stream contained duplicate terminal reasons");
      }
      finishReason = normalizeGoogleFinishReason(candidateFinishReason);
      sawFinishReason = true;
    }
  }

  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) {
      throw invalidGoogleStream(context, "stream chunk was not binary data");
    }
    if (chunk.byteLength > MAX_GOOGLE_SSE_CHUNK_BYTES) {
      throw invalidGoogleStream(
        context,
        `SSE chunk exceeded ${MAX_GOOGLE_SSE_CHUNK_BYTES} bytes`,
      );
    }
    let decodedChunk: string;
    try {
      decodedChunk = decoder.decode(chunk, { stream: true });
    } catch {
      throw invalidGoogleStream(context, "stream contained invalid UTF-8");
    }
    if (decodedChunk.length > MAX_GOOGLE_SSE_BUFFER_CODE_UNITS - buffer.length) {
      throw invalidGoogleStream(
        context,
        `SSE buffer exceeded ${MAX_GOOGLE_SSE_BUFFER_CODE_UNITS} code units`,
      );
    }
    buffer += decodedChunk;
    let parsed: ReturnType<typeof parseSseChunk>;
    try {
      parsed = parseSseChunk(buffer);
    } catch {
      throw invalidGoogleStream(context, "SSE event framing was malformed");
    }
    buffer = parsed.remainder;
    for (const event of parsed.events) {
      yield* processEvent(event);
    }
  }

  let decodedTail: string;
  try {
    decodedTail = decoder.decode();
  } catch {
    throw invalidGoogleStream(context, "stream contained invalid UTF-8");
  }
  if (decodedTail.length > MAX_GOOGLE_SSE_BUFFER_CODE_UNITS - buffer.length) {
    throw invalidGoogleStream(
      context,
      `SSE buffer exceeded ${MAX_GOOGLE_SSE_BUFFER_CODE_UNITS} code units`,
    );
  }
  buffer += decodedTail;
  if (buffer.trim().length > 0) {
    let parsed: ReturnType<typeof parseSseChunk>;
    try {
      parsed = parseFinalSseChunk(buffer);
    } catch {
      throw invalidGoogleStream(context, "trailing SSE event was malformed");
    }
    for (const event of parsed.events) {
      yield* processEvent(event);
    }
  }

  if (!sawCandidateEnvelope) {
    throw invalidGoogleStream(context, "stream contained no candidate envelope");
  }
  if (!sawFinishReason && !sawDone) {
    throw invalidGoogleStream(context, "stream ended before a terminal marker");
  }
  try {
    toolCallRegistry.assertSettled();
  } catch {
    throw invalidGoogleStream(
      context,
      "candidate executable code had no matching execution result",
    );
  }
  const contentFiltered = isContentFilterFinishReason(finishReason);
  if (!sawOutput && !contentFiltered) {
    throw invalidGoogleStream(context, "stream contained no supported output content");
  }

  if (reasoningId) {
    yield {
      type: "reasoning-end",
      id: reasoningId,
      ...(reasoningSignature !== undefined ? { signature: reasoningSignature } : {}),
    };
  }

  for (const run of rawTextRuns) {
    rawAssistantParts[run.index] = { ...run.part, text: run.text.toString() };
  }

  let providerMetadata: Record<string, unknown> | undefined;
  try {
    const mergedTextChunks = rawAssistantPartPositions.some((position, index) =>
      position !== index
    );
    providerMetadata = createGoogleProviderMetadata(
      rawAssistantParts,
      groundingMetadata,
      mergedTextChunks ? rawAssistantPartPositions : undefined,
      toolCallScope,
    );
  } catch {
    // The stream accounts for retained raw parts and correlation state under
    // the same byte ceiling as replay metadata. The final owned snapshot also
    // includes JSON container overhead and grounding metadata, so translate
    // any remaining snapshot-boundary failure into the stream's typed error
    // contract instead of leaking an implementation TypeError.
    throw invalidGoogleStream(context, "provider metadata could not be retained safely");
  }
  yield {
    type: "finish",
    finishReason: normalizeGoogleToolFinishReason(finishReason, seenToolCalls.size > 0),
    ...(usage ? { usage } : {}),
    ...(providerMetadata ? { providerMetadata } : {}),
  };
}

// Google completes function-call turns with STOP or only [DONE]. They require
// local tool execution even when text precedes the call. Keep explicit limits,
// filters, and the raw provider reason when one is present.
function normalizeGoogleToolFinishReason(
  reason: ReturnType<typeof normalizeGoogleFinishReason>,
  hasLocalCalls: boolean,
): ReturnType<typeof normalizeGoogleFinishReason> {
  if (!hasLocalCalls) return reason;
  if (reason === null) return "tool-calls";
  return typeof reason === "object" && reason.unified === "stop"
    ? { ...reason, unified: "tool-calls" }
    : reason;
}
