import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  readRuntimeProviderStreamFailureCause,
  readStreamFailureDiagnosticCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  createPrivateTextDecoder,
  encodePrivateText,
  privateTextSlice,
  privateTextStartsWith,
} from "#veryfront/security/private-text.ts";
import { StreamLifecycleFailure } from "#veryfront/agent/streaming/lifecycle/index.ts";
import { performanceMonotonicClock } from "../streaming/lifecycle/clock.ts";
import type { ChatStreamState } from "./chat-stream-handler.ts";
import { MAX_RUNTIME_PROVIDER_STREAM_RETRIES } from "./provider-stream-retry-policy.ts";
import { sendSSE } from "./sse-utils.ts";

const IntrinsicArraySome = Array.prototype.some;
const IntrinsicReflectApply = Reflect.apply;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectValues = Object.values;

function intrinsicArraySome<T>(values: readonly T[], predicate: (value: T) => unknown): boolean {
  return IntrinsicReflectApply(IntrinsicArraySome, values, [predicate]) as boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function hasRetryableProviderCause(error: unknown): boolean {
  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  if (providerFailure.found) {
    return isRecord(providerFailure.cause) && providerFailure.cause.retryable === true;
  }

  if (error instanceof StreamLifecycleFailure) {
    return error.lifecycleError.source === "provider" && error.lifecycleError.retryable === true;
  }

  return false;
}

export function readProviderStreamRetryAfterMs(error: unknown): unknown {
  // Active lifecycle mode keeps the provider error beside its failure, not on it.
  const providerFailure =
    error instanceof StreamLifecycleFailure && error.lifecycleError.source === "provider"
      ? readStreamFailureDiagnosticCause(error)
      : readRuntimeProviderStreamFailureCause(error);
  if (!providerFailure.found || !isRecord(providerFailure.cause)) return undefined;
  return ObjectGetOwnPropertyDescriptor(providerFailure.cause, "retryAfterMs")?.value;
}

/**
 * Progress a failed attempt made that a replay cannot take back. Reasoning is
 * excluded: the client has seen it only as closed reasoning blocks, and a replay
 * opens its own block instead of rewriting them.
 */
function hasRuntimeCommittedStreamProgress(state: ChatStreamState): boolean {
  return state.accumulatedText.length > 0 ||
    state.toolCalls.size > 0 || state.toolResults.length > 0 ||
    state.suppressedToolCalls.length > 0 || state.finishReason !== null ||
    intrinsicArraySome(ObjectValues(state.usage), (value) => value !== undefined && value !== 0);
}

/**
 * What one model call's provider attempts have sent to the client. Only
 * reasoning blocks can precede a replay; every other event commits the call.
 */
interface ProviderStreamAttemptOutput {
  sawNonReasoningEvent: boolean;
  /** Open reasoning blocks by id, with the observation their start carried. */
  openReasoningBlocks: Map<string, unknown>;
  /**
   * When the last non-empty reasoning delta was sent, or when the call started.
   * Strict stream watchdogs ignore delimiters and empty deltas, so those do not
   * count as progress here either.
   */
  lastProgressAtMs: number;
}

export function createProviderStreamAttemptOutput(): ProviderStreamAttemptOutput {
  return {
    sawNonReasoningEvent: false,
    openReasoningBlocks: createPrivateMap(),
    lastProgressAtMs: performanceMonotonicClock.nowMs(),
  };
}

export function noteProviderStreamAttemptChunk(
  output: ProviderStreamAttemptOutput,
  chunk: Uint8Array,
): void {
  const payload = createPrivateTextDecoder().decode(chunk);
  let event:
    | { type?: unknown; id?: unknown; delta?: unknown; privateRuntimeObservation?: unknown }
    | undefined;
  if (privateTextStartsWith(payload, "data: ")) {
    try {
      const parsed = privateJsonParse(privateTextSlice(payload, "data: ".length));
      if (isRecord(parsed)) event = parsed;
    } catch {
      event = undefined;
    }
  }
  if (event === undefined || typeof event.id !== "string") {
    output.sawNonReasoningEvent = true;
    return;
  }
  switch (event.type) {
    case "reasoning-start":
      output.openReasoningBlocks.set(event.id, event.privateRuntimeObservation);
      return;
    case "reasoning-delta":
      if (typeof event.delta === "string" && event.delta.length > 0) {
        output.lastProgressAtMs = performanceMonotonicClock.nowMs();
      }
      return;
    case "reasoning-end":
      output.openReasoningBlocks.delete(event.id);
      return;
    default:
      output.sawNonReasoningEvent = true;
  }
}

/**
 * Close the reasoning blocks a failed attempt left open. A provider that rejects
 * its stream mid-reasoning ends the attempt without a `reasoning-end`, and the
 * replay must not open its own block inside an unterminated one.
 */
export function closeProviderStreamAttemptReasoning(
  output: ProviderStreamAttemptOutput,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
): void {
  for (const [id, observation] of output.openReasoningBlocks) {
    sendSSE(controller, encoder, {
      type: "reasoning-end",
      id,
      ...(observation === undefined ? {} : { privateRuntimeObservation: observation }),
    });
  }
}

/**
 * Give a replay's reasoning blocks their own ids. Providers restart block ids on
 * every request, and stream consumers treat a repeated id as a replay of the
 * closed block: they drop its content and the signature on its end event.
 */
export function rewriteReplayReasoningSseChunkId(
  chunk: Uint8Array,
  retryAttempt: number,
  encoder: TextEncoder,
): Uint8Array {
  if (retryAttempt === 0) return chunk;
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) return chunk;
  let event: unknown;
  try {
    event = privateJsonParse(privateTextSlice(payload, "data: ".length));
  } catch {
    return chunk;
  }
  if (
    !isRecord(event) || typeof event.id !== "string" ||
    (event.type !== "reasoning-start" && event.type !== "reasoning-delta" &&
      event.type !== "reasoning-end")
  ) {
    return chunk;
  }
  const id = `${event.id}:retry:${retryAttempt}`;
  return encodePrivateText(`data: ${privateJsonStringify({ ...event, id })}\n\n`, encoder);
}

export function canReplayProviderStream(input: {
  state: ChatStreamState;
  attempts: number;
  abortSignal: AbortSignal | undefined;
  hasUsageProgress: boolean;
  attemptOutput: ProviderStreamAttemptOutput;
}): boolean {
  return input.attempts < MAX_RUNTIME_PROVIDER_STREAM_RETRIES &&
    (input.abortSignal === undefined || !isAbortSignalAborted(input.abortSignal)) &&
    !input.hasUsageProgress &&
    !input.attemptOutput.sawNonReasoningEvent &&
    !hasRuntimeCommittedStreamProgress(input.state);
}

export function isTextSseChunk(chunk: Uint8Array): boolean {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return false;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as {
      type?: unknown;
    };
    return event.type === "text-start" || event.type === "text-delta" ||
      event.type === "text-end";
  } catch {
    return false;
  }
}

export function isTextEndSseChunk(chunk: Uint8Array): boolean {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return false;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as {
      type?: unknown;
    };
    return event.type === "text-end";
  } catch {
    return false;
  }
}

export function textDeltaFromSseChunk(chunk: Uint8Array): string | undefined {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return undefined;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    return event.type === "text-delta" && typeof event.delta === "string" ? event.delta : undefined;
  } catch {
    return undefined;
  }
}

export function stripLeadingText(
  text: string,
  remainingPrefixLength: number,
): { text: string; remainingPrefixLength: number } {
  const consumedLength = Math.min(text.length, remainingPrefixLength);
  return {
    text: privateTextSlice(text, consumedLength),
    remainingPrefixLength: remainingPrefixLength - consumedLength,
  };
}

export function stripTextDeltaPrefixFromSseChunk(
  chunk: Uint8Array,
  remainingPrefixLength: number,
  encoder: TextEncoder,
): { chunk: Uint8Array | undefined; remainingPrefixLength: number } {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return { chunk, remainingPrefixLength };
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    if (event.type !== "text-delta" || typeof event.delta !== "string") {
      return { chunk, remainingPrefixLength };
    }
    const stripped = stripLeadingText(event.delta, remainingPrefixLength);
    if (stripped.text.length === 0) {
      return { chunk: undefined, remainingPrefixLength: stripped.remainingPrefixLength };
    }
    return {
      chunk: encodePrivateText(
        `data: ${privateJsonStringify({ ...event, delta: stripped.text })}\n\n`,
        encoder,
      ),
      remainingPrefixLength: stripped.remainingPrefixLength,
    };
  } catch {
    return { chunk, remainingPrefixLength };
  }
}

export function rewriteRecoveryTextSseChunkId(
  chunk: Uint8Array,
  fallbackId: string,
  encoder: TextEncoder,
): Uint8Array {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return chunk;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    if (
      event.type !== "text-start" && event.type !== "text-delta" &&
      event.type !== "text-end"
    ) {
      return chunk;
    }
    const id = typeof event.id === "string" && event.id.length > 0
      ? `${event.id}:recovery`
      : fallbackId;
    return encodePrivateText(`data: ${privateJsonStringify({ ...event, id })}\n\n`, encoder);
  } catch {
    return chunk;
  }
}
