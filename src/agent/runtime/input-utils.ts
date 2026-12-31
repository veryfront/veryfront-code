import { mapPrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { privateTextTrim } from "#veryfront/security/private-text.ts";
import type { Message } from "#veryfront/agent/types.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import {
  isRuntimeGeneratedUserMessage,
  markRuntimeGeneratedUserMessage,
} from "./runtime-message-origin.ts";

const syntheticMessageIds = createPrivateWeakStore<object, true>();
const syntheticMessageTimestamps = createPrivateWeakStore<object, true>();
const syntheticMessageIdValues = createPrivateWeakStore<object, string>();
const syntheticMessageTimestampValues = createPrivateWeakStore<object, number>();

/** Whether normalization supplied this message id from the wall clock. */
export function hasSyntheticMessageId(message: Message): boolean {
  return syntheticMessageIds.get(message) === true;
}

/** Whether normalization supplied this message timestamp from the wall clock. */
export function hasSyntheticMessageTimestamp(message: Message): boolean {
  return syntheticMessageTimestamps.get(message) === true;
}

/** Whether this message still carries the id supplied by normalization. */
export function hasUnchangedSyntheticMessageId(
  message: Message,
  id: string,
): boolean {
  return syntheticMessageIds.get(message) === true && syntheticMessageIdValues.get(message) === id;
}

/** Whether this message still carries the timestamp supplied by normalization. */
export function hasUnchangedSyntheticMessageTimestamp(
  message: Message,
  timestamp: number | undefined,
): boolean {
  return syntheticMessageTimestamps.get(message) === true &&
    syntheticMessageTimestampValues.get(message) === timestamp;
}

/** Preserve synthesized-field provenance when middleware clones a message. */
export function propagateSyntheticMessageMarks(source: Message, target: Message): void {
  if (syntheticMessageIds.get(source) === true) {
    syntheticMessageIds.set(target, true);
    const id = syntheticMessageIdValues.get(source);
    if (id !== undefined) syntheticMessageIdValues.set(target, id);
  }
  if (syntheticMessageTimestamps.get(source) === true) {
    syntheticMessageTimestamps.set(target, true);
    const timestamp = syntheticMessageTimestampValues.get(source);
    if (timestamp !== undefined) syntheticMessageTimestampValues.set(target, timestamp);
  }
}

export function normalizeInput(input: string | Message[]): Message[] {
  const now = Date.now();

  if (typeof input === "string") {
    const message: Message = {
      id: `msg_${now}`,
      role: "user",
      parts: [{ type: "text", text: input }],
      timestamp: now,
    };
    syntheticMessageIds.set(message, true);
    syntheticMessageTimestamps.set(message, true);
    syntheticMessageIdValues.set(message, message.id);
    syntheticMessageTimestampValues.set(message, message.timestamp!);
    return [message];
  }

  return mapPrivateArray(input, (msg, index) => {
    if (typeof msg.id === "string" && privateTextTrim(msg.id).length === 0) {
      throw INVALID_ARGUMENT.create({ detail: "Message id cannot be empty." });
    }

    const normalized = {
      ...msg,
      id: msg.id ?? `msg_${now}_${index}`,
      timestamp: msg.timestamp ?? now,
    };
    if (msg.id == null) {
      syntheticMessageIds.set(normalized, true);
      syntheticMessageIdValues.set(normalized, normalized.id);
    } else if (syntheticMessageIds.get(msg) === true) {
      syntheticMessageIds.set(normalized, true);
      syntheticMessageIdValues.set(
        normalized,
        syntheticMessageIdValues.get(msg) ?? normalized.id,
      );
    }
    if (msg.timestamp == null || syntheticMessageTimestamps.get(msg) === true) {
      syntheticMessageTimestamps.set(normalized, true);
      syntheticMessageTimestampValues.set(
        normalized,
        msg.timestamp == null
          ? normalized.timestamp!
          : syntheticMessageTimestampValues.get(msg) ?? normalized.timestamp!,
      );
    }
    return isRuntimeGeneratedUserMessage(msg)
      ? markRuntimeGeneratedUserMessage(normalized)
      : normalized;
  });
}

/**
 * Resolve the message set to persist for a turn once middleware has run.
 *
 * Memory is written after the middleware chain accepts the turn, so a rejected
 * message is never stored and replayed unvalidated on a later turn. The
 * middleware context must be built over the normalized messages: a middleware
 * that mutates a message in place then mutates exactly what is persisted and
 * dispatched, while one that replaces `context.input` (sanitization) hands
 * back a value that is re-normalized before being persisted.
 */
export function resolveValidatedTurnInput(
  contextInput: string | Message[],
  normalizedInput: Message[],
): Message[] {
  return contextInput === normalizedInput ? normalizedInput : normalizeInput(contextInput);
}

export function accumulateUsage(
  total: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheCreation1hInputTokens?: number;
    cacheReadInputTokens?: number;
    reasoningTokens?: number;
    billableInputTokens?: number;
    billableOutputTokens?: number;
    /** Runtime-reported internal provider cost in USD, not a customer charge or `providerCostUsd` alias. */
    costUsd?: number;
    /** Internal provider cost for input in USD. */
    providerInputCostUsd?: number;
    /** Internal provider cost for output in USD. */
    providerOutputCostUsd?: number;
    /** Total internal provider cost in USD. */
    providerCostUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontInputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontOutputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontBilledUsd?: number;
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
  },
  usage: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheCreation1hInputTokens?: number;
    cacheReadInputTokens?: number;
    reasoningTokens?: number;
    billableInputTokens?: number;
    billableOutputTokens?: number;
    /** Runtime-reported internal provider cost in USD, not a customer charge or `providerCostUsd` alias. */
    costUsd?: number;
    /** Internal provider cost for input in USD. */
    providerInputCostUsd?: number;
    /** Internal provider cost for output in USD. */
    providerOutputCostUsd?: number;
    /** Total internal provider cost in USD. */
    providerCostUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontInputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontOutputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontBilledUsd?: number;
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
  },
): void {
  total.promptTokens += usage.promptTokens ?? 0;
  total.completionTokens += usage.completionTokens ?? 0;
  total.totalTokens += usage.totalTokens ?? 0;
  if (typeof usage.cachedInputTokens === "number") {
    total.cachedInputTokens = (total.cachedInputTokens ?? 0) + usage.cachedInputTokens;
  }
  if (typeof usage.cacheCreationInputTokens === "number") {
    total.cacheCreationInputTokens = (total.cacheCreationInputTokens ?? 0) +
      usage.cacheCreationInputTokens;
  }
  if (typeof usage.cacheCreation1hInputTokens === "number") {
    total.cacheCreation1hInputTokens = (total.cacheCreation1hInputTokens ?? 0) +
      usage.cacheCreation1hInputTokens;
  }
  if (typeof usage.cacheReadInputTokens === "number") {
    total.cacheReadInputTokens = (total.cacheReadInputTokens ?? 0) + usage.cacheReadInputTokens;
  }
  if (typeof usage.reasoningTokens === "number") {
    total.reasoningTokens = (total.reasoningTokens ?? 0) + usage.reasoningTokens;
  }
  if (typeof usage.billableInputTokens === "number") {
    total.billableInputTokens = (total.billableInputTokens ?? 0) + usage.billableInputTokens;
  }
  if (typeof usage.billableOutputTokens === "number") {
    total.billableOutputTokens = (total.billableOutputTokens ?? 0) + usage.billableOutputTokens;
  }
  if (typeof usage.costUsd === "number") {
    total.costUsd = (total.costUsd ?? 0) + usage.costUsd;
  }
  if (typeof usage.providerCostUsd === "number") {
    total.providerCostUsd = (total.providerCostUsd ?? 0) + usage.providerCostUsd;
  }
  if (typeof usage.providerInputCostUsd === "number") {
    total.providerInputCostUsd = (total.providerInputCostUsd ?? 0) + usage.providerInputCostUsd;
  }
  if (typeof usage.providerOutputCostUsd === "number") {
    total.providerOutputCostUsd = (total.providerOutputCostUsd ?? 0) + usage.providerOutputCostUsd;
  }
  if (typeof usage.costCredits === "number") {
    total.costCredits = (total.costCredits ?? 0) + usage.costCredits;
  }
  if (usage.costSource) {
    total.costSource = total.costSource && total.costSource !== usage.costSource
      ? "partial"
      : usage.costSource;
  }
  if (usage.billingMode) {
    total.billingMode = total.billingMode === "deferred" || usage.billingMode === "deferred"
      ? "deferred"
      : usage.billingMode;
  }
  if (usage.usageCaptureStatus) {
    total.usageCaptureStatus =
      total.usageCaptureStatus && total.usageCaptureStatus !== usage.usageCaptureStatus
        ? "partial"
        : usage.usageCaptureStatus;
  }
}

export function getMaxSteps(
  configuredMaxSteps: number | undefined,
  edgeMaxSteps: number | undefined,
  executionPolicyLimit: number = Infinity,
  defaultMaxSteps: number = 20,
): number {
  assertStepLimit(configuredMaxSteps, "Configured maxSteps");
  assertStepLimit(edgeMaxSteps, "Edge maxSteps");
  assertStepLimit(defaultMaxSteps, "Default maxSteps");
  if (executionPolicyLimit !== Infinity) {
    assertStepLimit(executionPolicyLimit, "Execution policy maxSteps");
  }

  const effectiveMaxSteps = edgeMaxSteps ?? configuredMaxSteps ?? defaultMaxSteps;
  return Math.min(effectiveMaxSteps, executionPolicyLimit);
}

function assertStepLimit(value: number | undefined, label: string): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw INVALID_ARGUMENT.create({
      detail: `${label} must be a positive safe integer`,
    });
  }
}
