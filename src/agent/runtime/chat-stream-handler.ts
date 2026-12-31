import type { CreditLimit } from "#veryfront/chat/credit-limit.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";
import { isPersistedReasoningPart } from "./streamed-assistant-message.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { isTerminalRunControlError } from "./terminal-run-control.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { pushPrivateArray, somePrivateArray } from "#veryfront/security/private-array.ts";
import { getPrivateAsyncIterator } from "#veryfront/security/private-iterator.ts";
import {
  closePrivateStream,
  createPrivateReadableStream,
  enqueuePrivateStream,
  errorPrivateStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";
/**
 * Model Runtime Stream Handler
 *
 * Processes model-runtime `streamText()` fullStream parts and emits SSE
 * events in the Data Stream Protocol format. Stream parts map 1:1 to the
 * framework SSE protocol with minimal field remapping.
 *
 * @module agent/runtime/chat-stream-handler
 */

import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";

import type { RuntimeStreamPart, RuntimeStreamResult } from "./runtime-tool-types.ts";
import type { ModelRuntime } from "#veryfront/provider/types.ts";
import { forwardVeryfrontCloudModelFacts } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import {
  createRuntimeProviderStreamFailure,
  readRuntimeProviderStreamFailureCause,
  recordStreamFailureDiagnosticCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { createStreamingPIIFilter } from "../middleware/security/validator.ts";
import { sendSSE } from "./sse-utils.ts";
import {
  introduceToolCallOccurrence,
  isToolCallOccurrenceScopeEnabled,
  retainToolCallOccurrence,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  mergeToolCallInput,
  mergeToolInputDelta,
  parseToolInputObject,
  stripLeadingEmptyObjectPlaceholder,
} from "../streaming/data-stream.ts";
import { getToolDisplay, isDynamicTool, UnknownConfiguredToolsError } from "./tool-helpers.ts";
import type { ToolDisplay } from "#veryfront/tool/display.ts";
import {
  getStreamErrorMessage,
  hasCompletedStepSignal,
  isLateProviderBodyReadError,
  readStreamOutcomeFailureCause,
  resolveKnownProviderTerminalError,
} from "../streaming/stream-outcome.ts";
import { serverLogger } from "#veryfront/utils";
import { isAnyDebugEnabled } from "#veryfront/utils/constants/env.ts";
import { SpanKind } from "#veryfront/observability";
import { setActiveSpanAttributes } from "#veryfront/observability/tracing/otlp-setup.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { recordOperatorFailureCode } from "#veryfront/observability/operator-failure-code.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  createStreamFirstTokenTiming,
  type StreamFirstTokenTiming,
} from "./stream-first-token-timing.ts";
import { withToolInputStatusTransitions } from "#veryfront/provider/runtime-loader/tool-input-status.ts";
import {
  applyLifecycleSnapshotToChatStreamState,
  createRuntimeStreamProviderAdapter,
  createStreamLifecycleLiveAdapter,
  createStreamLifecycleObserver,
  resolveStreamLifecyclePolicy,
  runStreamLifecycle,
  type StreamLifecycleError,
  StreamLifecycleFailure,
  type StreamLifecyclePolicy,
  type StreamOutcome,
  toLegacyRuntimeUsage,
} from "#veryfront/agent/streaming/lifecycle/index.ts";
import type { StreamLifecycleMode } from "./stream-lifecycle-mode.ts";
import {
  createStreamLifecycleShadow,
  type StreamLifecycleShadowDivergence,
  type StreamLifecycleShadowReport,
} from "./stream-lifecycle-shadow.ts";
import { stringifyToolError, throwIfAborted } from "./error-utils.ts";
import {
  redactSensitive,
  sanitizeSerializedError,
  sanitizeUrlCredentials,
} from "#veryfront/utils/logger/redact.ts";
import { buildRuntimeUsageTraceAttributes } from "./trace-usage.ts";
import {
  getToolResultError,
  isIntegrationAuthenticationActionResult,
  isProviderToolResultError,
} from "#veryfront/tool/result.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { isStatefulTurnCycleError } from "#veryfront/agent/runtime/stateful-turn-lineage.ts";
import { AGENT_CONTEXT_WINDOW_EXCEEDED } from "#veryfront/errors";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import {
  EMPTY_RESPONSE_ERROR_CODE,
  isRuntimeEmptyResponseError,
} from "./empty-response-recovery.ts";

const hasOwn = Object.hasOwn;
const isArray = Array.isArray;

const logger = serverLogger.component("agent");
const LOCAL_TOOL_COMMIT_GRACE_MS = 250;
const LOCAL_TOOL_INPUT_IDLE_MS = 15_000;

class ProviderFirstProgressTimeoutError extends Error {
  constructor() {
    super("Provider stream timed out before producing output");
    this.name = "ProviderFirstProgressTimeoutError";
  }
}

const FIRST_PROGRESS_TIMEOUT_CODE = "FIRST_PROGRESS_TIMEOUT";
const SEMANTIC_IDLE_TIMEOUT_CODE = "SEMANTIC_IDLE_TIMEOUT";
const FIRST_PROGRESS_TIMEOUT_MESSAGE = "Provider did not produce semantic progress";

/** Data part carrying a tool call's input activity status. */
const TOOL_CALL_STATUS_PART_TYPE = "data-tool-call-status";

/** Curated public event for a provider stream that never produced output. */
function resolveProviderFirstProgressTimeout(
  error: unknown,
): RuntimeStreamErrorEvent | undefined {
  return error instanceof ProviderFirstProgressTimeoutError
    ? { type: "error", error: FIRST_PROGRESS_TIMEOUT_MESSAGE, code: FIRST_PROGRESS_TIMEOUT_CODE }
    : undefined;
}

type TraceAttributePrimitive = string | number | boolean;
type TraceAttributeValue = TraceAttributePrimitive | readonly TraceAttributePrimitive[];

/**
 * Tool input activity a `data-tool-call-status` part reports.
 *
 * `withToolInputStatusTransitions` injects these parts from `tool-input-start`
 * and `tool-input-delta`, upstream of this handler's own tool-call tracking.
 */
export interface StreamingToolCallInputStatus {
  toolCallName: string | null;
  status: "pending_input" | "streaming_input";
}

export interface StreamingToolCall {
  id: string;
  name: string;
  arguments: string;
  inputDeltas?: string[];
  inputAnnounced?: boolean;
  inputAvailable?: boolean;
  providerExecuted?: boolean;
  dynamic?: boolean;
  /** Latest input status held back until this call's start is announced. */
  pendingInputStatus?: StreamingToolCallInputStatus;
}

export interface StreamingToolResult {
  toolCallId: string;
  toolName: string;
  output?: unknown;
  error?: unknown;
  providerExecuted?: boolean;
  dynamic?: boolean;
  preliminary?: boolean;
}

export interface RuntimeStreamErrorEvent extends Record<string, unknown> {
  type: "error";
  error: string;
  code?: string;
  /** Which credit limit refused the request, when the gateway named one. */
  limit?: CreditLimit;
}

function creditLimitField(limit: CreditLimit | undefined): { limit?: CreditLimit } {
  return limit ? { limit: { kind: limit.kind } } : {};
}

function wrapRuntimeProviderReadableStream(
  stream: ReadableStream<unknown>,
): ReadableStream<unknown> {
  const reader = getPrivateStreamReader(stream);
  let released = false;
  const releaseReader = () => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  return createPrivateReadableStream<unknown>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            releaseReader();
            closePrivateStream(controller);
          } else enqueuePrivateStream(controller, next.value);
        } catch (error) {
          releaseReader();
          errorPrivateStream(
            controller,
            isStatefulTurnCycleError(error) ? error : createRuntimeProviderStreamFailure(error),
          );
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          releaseReader();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/** Mark failures thrown by a model and its stream as provider-originated. */
export function withRuntimeProviderStreamErrorProvenance<CallOptions, ContentPart>(
  model: ModelRuntime<CallOptions, ContentPart>,
): ModelRuntime<CallOptions, ContentPart> {
  const doStream = async (options: CallOptions) => {
    try {
      const result = await model.doStream(options);
      return {
        ...result,
        stream: wrapRuntimeProviderReadableStream(result.stream),
      };
    } catch (error) {
      if (isStatefulTurnCycleError(error)) throw error;
      throw createRuntimeProviderStreamFailure(error);
    }
  };
  const target = Object.create(model) as ModelRuntime<CallOptions, ContentPart>;
  const wrapped = new Proxy(target, {
    get(_target, property) {
      if (property === "doStream") return doStream;
      return Reflect.get(model, property, model);
    },
  });
  forwardVeryfrontCloudModelFacts(model, wrapped);
  return wrapped;
}

function isStreamLifecycleFailure(error: unknown): error is StreamLifecycleFailure {
  try {
    return error instanceof StreamLifecycleFailure;
  } catch {
    return false;
  }
}

/** Operator code for a run failure that names a tool the agent does not have. */
const AGENT_TOOLS_NOT_CONFIGURED_CODE = "AGENT_TOOLS_NOT_CONFIGURED";
/** Operator code for a run failure no curated diagnostic recognized. */
const RUNTIME_FAILURE_UNCLASSIFIED_CODE = "RUNTIME_FAILURE_UNCLASSIFIED";
/** Operator code for a provider-originated failure with no curated provider diagnostic. */
const PROVIDER_FAILURE_UNCLASSIFIED_CODE = "PROVIDER_FAILURE_UNCLASSIFIED";

const RUNTIME_ERROR_EVENT_FAILURE_SITE = {
  logMessage: "[chat-stream-handler] Run failure reported without a public code",
  spanEvent: "agent_run.unclassified_failure",
} as const;

function isUnknownConfiguredToolsError(error: unknown): boolean {
  try {
    return error instanceof UnknownConfiguredToolsError;
  } catch {
    return false;
  }
}

function resolveRuntimeFallbackErrorMessage(error: unknown): string {
  try {
    if (error instanceof UnknownConfiguredToolsError) {
      return "An agent tool is not configured correctly.";
    }
    return error instanceof Error ? error.message : String(error);
  } catch {
    try {
      return stringifyToolError(error);
    } catch {
      return "Unknown error";
    }
  }
}

/** Where an uncurated failure came from, when the caller knows it. */
type RuntimeFailureOrigin = "runtime" | "provider";

function resolveFallbackOperatorCode(error: unknown, origin: RuntimeFailureOrigin): string {
  if (isUnknownConfiguredToolsError(error)) return AGENT_TOOLS_NOT_CONFIGURED_CODE;
  if (origin === "provider") return PROVIDER_FAILURE_UNCLASSIFIED_CODE;
  return RUNTIME_FAILURE_UNCLASSIFIED_CODE;
}

/**
 * The caller sees the fallback message with no code. Operators get a platform code, chosen from
 * the error's class and known origin only, never from its text.
 */
function resolveRuntimeFallbackErrorEvent(
  error: unknown,
  origin: RuntimeFailureOrigin = "runtime",
): RuntimeStreamErrorEvent {
  recordOperatorFailureCode(
    resolveFallbackOperatorCode(error, origin),
    RUNTIME_ERROR_EVENT_FAILURE_SITE,
  );
  return { type: "error", error: resolveRuntimeFallbackErrorMessage(error) };
}

/** A pre-dispatch request budget rejection carries only its registered public title. */
function registeredContextWindowErrorEvent(error: unknown): RuntimeStreamErrorEvent | undefined {
  const snapshot = snapshotVeryfrontError(error);
  return snapshot?.slug === AGENT_CONTEXT_WINDOW_EXCEEDED.slug &&
      snapshot.category === AGENT_CONTEXT_WINDOW_EXCEEDED.category &&
      snapshot.status === AGENT_CONTEXT_WINDOW_EXCEEDED.status &&
      snapshot.title === AGENT_CONTEXT_WINDOW_EXCEEDED.title
    ? {
      type: "error",
      error: AGENT_CONTEXT_WINDOW_EXCEEDED.title,
      code: "AGENT_CONTEXT_WINDOW_EXCEEDED",
    }
    : undefined;
}

/**
 * The subset of an execution failure that may cross into a PUBLIC RunError.
 *
 * The SSE stream may carry a fallback `Error.message`, but the relay writes into
 * a durable, client-visible RunError. A non-provider failure there -- a
 * persistence error from `turnPersistence.finalize()`, say -- can carry database
 * URLs or internal paths, which AGENTS.md forbids in user-facing output. Only
 * curated provider diagnostics and explicitly public lifecycle messages are
 * relayed; anything else returns undefined so the relay keeps its neutral
 * boundary message.
 *
 * `limit` names the credit limit that blocked the request, so
 * a client reading the durable stream can tell an account balance from an
 * agent-run or provider-spend cap. Only the kind crosses: it is a closed set of
 * three public values, while the rest of a gateway `limit` body (amounts,
 * identifiers) is private.
 *
 * This records no operator failure code. A caller that needs the code logged
 * must also resolve the error event with `resolveRuntimeExecutionErrorEvent`,
 * which records it once; calling this alone leaves the failure without one.
 */
export function resolveRelayableExecutionFailure(
  error: unknown,
): { message: string; code?: string; limit?: CreditLimit } | undefined {
  if (isRuntimeEmptyResponseError(error)) {
    return { message: error.message, code: EMPTY_RESPONSE_ERROR_CODE };
  }
  const contextWindowError = registeredContextWindowErrorEvent(error);
  if (contextWindowError) {
    return { message: contextWindowError.error, code: contextWindowError.code };
  }
  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  if (providerFailure.found) {
    const timeout = resolveProviderFirstProgressTimeout(providerFailure.cause);
    if (timeout) return { message: timeout.error, code: timeout.code };
    const knownProviderError = resolveKnownProviderTerminalError(providerFailure.cause);
    if (!knownProviderError) return undefined;
    return {
      message: knownProviderError.message,
      ...(knownProviderError.code ? { code: knownProviderError.code } : {}),
      ...creditLimitField(knownProviderError.limit),
    };
  }

  if (isStreamLifecycleFailure(error)) {
    // Records nothing: see the contract above.
    const event = streamLifecycleFailureEvent(error);
    return {
      message: event.error,
      ...(event.code ? { code: event.code } : {}),
      ...creditLimitField(event.limit),
    };
  }

  return undefined;
}

/** The public code a lifecycle failure shows callers, if it has one. */
function streamLifecyclePublicCode(error: StreamLifecycleFailure): string | undefined {
  const lifecycleCode = error.lifecycleError.code;
  if (lifecycleCode === "PROVIDER_TERMINAL_ERROR") {
    return error.lifecycleError.providerCode || undefined;
  }
  if (
    lifecycleCode === FIRST_PROGRESS_TIMEOUT_CODE || lifecycleCode === SEMANTIC_IDLE_TIMEOUT_CODE
  ) {
    return lifecycleCode;
  }
  return undefined;
}

/** The caller-visible event for a lifecycle failure. Records nothing. */
function streamLifecycleFailureEvent(error: StreamLifecycleFailure): RuntimeStreamErrorEvent {
  const lifecycleCode = error.lifecycleError.code;
  const publicCode = streamLifecyclePublicCode(error);
  return {
    type: "error",
    error: error.lifecycleError.publicMessage,
    ...(publicCode ? { code: publicCode } : {}),
    ...(lifecycleCode === "PROVIDER_TERMINAL_ERROR"
      ? creditLimitField(error.lifecycleError.providerLimit)
      : {}),
  };
}

/** Every lifecycle failure code is a platform constant, so each one is its own operator code. */
const LIFECYCLE_OPERATOR_CODES: Readonly<Record<StreamLifecycleError["code"], true>> = {
  FIRST_PROGRESS_TIMEOUT: true,
  SEMANTIC_IDLE_TIMEOUT: true,
  TOOL_INPUT_TIMEOUT: true,
  TOOL_INPUT_INCOMPLETE: true,
  STREAM_ATTEMPT_TIMEOUT: true,
  PROTOCOL_VIOLATION: true,
  PROVIDER_STREAM_ERROR: true,
  PROVIDER_TERMINAL_ERROR: true,
};

/**
 * A lifecycle failure the caller sees without a code still names its lifecycle code to operators.
 * A value outside the closed set records the unclassified runtime code instead.
 */
function recordLifecycleFailureCode(error: StreamLifecycleFailure): void {
  const lifecycleCode: unknown = error.lifecycleError.code;
  const code =
    typeof lifecycleCode === "string" && Object.hasOwn(LIFECYCLE_OPERATOR_CODES, lifecycleCode)
      ? lifecycleCode
      : RUNTIME_FAILURE_UNCLASSIFIED_CODE;
  recordOperatorFailureCode(code, RUNTIME_ERROR_EVENT_FAILURE_SITE);
}

function unclassifiedProviderFailureEvent(): RuntimeStreamErrorEvent {
  recordOperatorFailureCode(PROVIDER_FAILURE_UNCLASSIFIED_CODE, RUNTIME_ERROR_EVENT_FAILURE_SITE);
  return { type: "error", error: "Provider stream failed" };
}

/** Serialize an outer runtime failure without inferring provider provenance. */
export function resolveRuntimeExecutionErrorEvent(error: unknown): RuntimeStreamErrorEvent {
  if (isTerminalRunControlError(error)) {
    return { type: "error", error: error.message, code: error.code };
  }
  if (isRuntimeEmptyResponseError(error)) {
    return {
      type: "error",
      error: error.message,
      code: EMPTY_RESPONSE_ERROR_CODE,
    };
  }
  const contextWindowError = registeredContextWindowErrorEvent(error);
  if (contextWindowError) return contextWindowError;
  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  if (providerFailure.found) {
    const timeout = resolveProviderFirstProgressTimeout(providerFailure.cause);
    if (timeout) return timeout;
    const knownProviderError = resolveKnownProviderTerminalError(providerFailure.cause);
    return knownProviderError
      ? {
        type: "error",
        error: knownProviderError.message,
        code: knownProviderError.code,
        ...creditLimitField(knownProviderError.limit),
      }
      : unclassifiedProviderFailureEvent();
  }
  if (isStreamLifecycleFailure(error)) return resolveRuntimeStreamErrorEvent(error);
  return resolveRuntimeFallbackErrorEvent(error);
}

/**
 * Preserve only curated provider terminal details across the runtime stream boundary.
 *
 * `origin` only picks the operator code recorded for an uncurated failure; the event is the same.
 */
export function resolveRuntimeStreamErrorEvent(
  error: unknown,
  origin: RuntimeFailureOrigin = "runtime",
): RuntimeStreamErrorEvent {
  try {
    const contextWindowError = registeredContextWindowErrorEvent(error);
    if (contextWindowError) return contextWindowError;
    if (error instanceof StreamLifecycleFailure) {
      const event = streamLifecycleFailureEvent(error);
      if (!event.code) recordLifecycleFailureCode(error);
      return event;
    }

    const knownProviderError = resolveKnownProviderTerminalError(error);
    if (knownProviderError) {
      return {
        type: "error",
        error: knownProviderError.message,
        code: knownProviderError.code,
        ...creditLimitField(knownProviderError.limit),
      };
    }

    return resolveRuntimeFallbackErrorEvent(error, origin);
  } catch {
    return resolveRuntimeFallbackErrorEvent(error, origin);
  }
}

/**
 * Resolve a tool's declared labels, preferring the step's own definitions.
 *
 * Every lifecycle mode routes its `tool-input-start` through one of the three
 * call sites that use this, so a declaration reaches the UI whichever
 * implementation produced the event.
 */
export function createToolDisplayResolver(
  callbacks: ChatStreamCallbacks | undefined,
): (toolName: string) => Readonly<ToolDisplay> | undefined {
  const declared = callbacks?.toolDisplays;
  return (toolName) => {
    const own = declared && hasOwn(declared, toolName) ? declared[toolName] : undefined;
    return own ?? getToolDisplay(toolName);
  };
}

/** Stamp the declared labels onto a `tool-input-start` event, if it has any. */
export function withToolDisplay<T extends { type: string; toolName?: string }>(
  event: T,
  resolve: (toolName: string) => Readonly<ToolDisplay> | undefined,
): T {
  if (event.type !== "tool-input-start" || typeof event.toolName !== "string") return event;
  if (hasOwn(event, "display")) return event;
  const display = resolve(event.toolName);
  return display ? { ...event, display } : event;
}

/**
 * Flush a tool call's buffered `tool-input-start` and input deltas to the
 * client.
 *
 * The start event is withheld until the call commits — `tool-input-end`,
 * `tool-input-available` or `tool-call`. `tool-call` rebuilds the entry from
 * its own `toolName` and announces from there, so a name that supersedes the
 * one seen at `tool-input-start` is the one the client is given, and the
 * superseded name never reaches the wire.
 *
 * Idempotent via `inputAnnounced`, which is also what gates the terminal
 * `tool-output-error`. A call whose stream ended before any commit event was
 * never announced, so it must be announced here before its failure can
 * render. Such a call has no superseding name to wait for: the event that
 * would carry one never arrived, and `inputAvailable` stays false, which is
 * what makes that terminal path reachable at all.
 *
 * A tool input status held while the start was withheld is replayed last, so
 * the status always follows the call it describes.
 */
export function announceStreamedToolCallInput(
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  toolCall: StreamingToolCall,
  isDynamic: (toolName: string) => boolean = isDynamicTool,
  getDisplay: (toolName: string) => Readonly<ToolDisplay> | undefined = getToolDisplay,
): void {
  if (toolCall.inputAnnounced === true) {
    return;
  }

  const dynamic = toolCall.dynamic ?? isDynamic(toolCall.name);
  const display = getDisplay(toolCall.name);
  const occurrenceId = introduceToolCallOccurrence(toolCall);
  sendSSE(controller, encoder, {
    type: "tool-input-start",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    ...(display ? { display } : {}),
    ...(occurrenceId ? { privateToolCallOccurrenceId: occurrenceId } : {}),
    ...(dynamic ? { dynamic: true } : {}),
  });

  const deltas = toolCall.inputDeltas ?? [];
  for (let index = 0; index < deltas.length; index++) {
    if (!hasOwn(deltas, index)) continue;
    const delta = deltas[index]!;
    sendSSE(controller, encoder, {
      type: "tool-input-delta",
      toolCallId: toolCall.id,
      inputTextDelta: delta,
    });
  }

  toolCall.inputAnnounced = true;

  const heldStatus = toolCall.pendingInputStatus;
  if (heldStatus) {
    delete toolCall.pendingInputStatus;
    sendToolCallInputStatus(controller, encoder, toolCall.id, {
      ...heldStatus,
      toolCallName: toolCall.name,
    });
  }
}

/** Send one tool input status to the client as the data part it arrived as. */
function sendToolCallInputStatus(
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  toolCallId: string,
  status: StreamingToolCallInputStatus,
): void {
  sendSSE(controller, encoder, {
    type: TOOL_CALL_STATUS_PART_TYPE,
    data: {
      toolCallId,
      toolCallName: status.toolCallName,
      status: status.status,
    },
  });
}

/**
 * Read a `data-tool-call-status` part's payload, or null when it names no call.
 *
 * The part is injected upstream of this handler, so its shape is validated here
 * rather than trusted.
 */
function readToolCallInputStatus(
  part: RuntimeStreamPart,
): (StreamingToolCallInputStatus & { toolCallId: string }) | null {
  const data = "data" in part ? part.data : undefined;
  if (!isRecord(data)) return null;
  const { toolCallId, toolCallName, status } = data;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) return null;
  if (status !== "pending_input" && status !== "streaming_input") return null;
  return {
    toolCallId,
    toolCallName: typeof toolCallName === "string" ? toolCallName : null,
    status,
  };
}

export interface StreamingReasoningPart {
  id: string;
  text: string;
  signature?: string;
  redactedData?: string;
}

export interface ChatStreamState {
  accumulatedText: string;
  reasoningParts: StreamingReasoningPart[];
  finishReason: string | null;
  providerMetadata?: Record<string, unknown>;
  toolCalls: Map<string, StreamingToolCall>;
  toolResults: StreamingToolResult[];
  suppressedToolCalls: { id: string; name: string }[];
  usage: {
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
    /** Internal provider cost in USD. Use `costCredits` for customer charges. */
    costUsd?: number;
    /** Internal provider input cost in USD. Use `costCredits` for customer charges. */
    providerInputCostUsd?: number;
    /** Internal provider output cost in USD. Use `costCredits` for customer charges. */
    providerOutputCostUsd?: number;
    /** Total internal provider cost in USD. Use `costCredits` for customer charges. */
    providerCostUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontInputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontOutputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontBilledUsd?: number;
    /** Customer charge in credits. */
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
  };
  streamOutcome?: StreamOutcome;
}

export interface ChatStreamCallbacks {
  /** Mask assistant text before delivery and persistence. */
  filterPII?: boolean;
  /** Buffer schema output and filter JSON string values without changing numeric tokens. */
  structuredOutput?: boolean;
  onChunk?: (chunk: string) => void;
  onUsage?: (usage: {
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
    /** Internal provider cost in USD. Use `costCredits` for customer charges. */
    costUsd?: number;
    /** Internal provider input cost in USD. Use `costCredits` for customer charges. */
    providerInputCostUsd?: number;
    /** Internal provider output cost in USD. Use `costCredits` for customer charges. */
    providerOutputCostUsd?: number;
    /** Total internal provider cost in USD. Use `costCredits` for customer charges. */
    providerCostUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontInputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontOutputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontBilledUsd?: number;
    /** Customer charge in credits. */
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
  }) => void;
  providerExecutedToolNames?: readonly string[];
  availableToolNames?: readonly string[];
  /** Configured tools to flag as dynamic beyond the project registry. */
  dynamicToolNames?: readonly string[];
  /**
   * Declared state labels of the tools this step exposes, by name. Takes
   * precedence over the project registry, which cannot tell a config-only or
   * replaced tool apart from a registered one sharing its name.
   */
  toolDisplays?: Readonly<Record<string, Readonly<ToolDisplay>>>;
  localToolInputIdleTimeoutMs?: number;
  localToolCommitGraceMs?: number;
  requireProviderFinish?: boolean;
  streamRequiresFinish?: boolean;
  streamIdleTimeoutMs?: number;
  streamLifecycleMode?: StreamLifecycleMode;
  streamLifecyclePolicy?: Partial<StreamLifecyclePolicy>;
  onLifecycleShadowReport?: (report: StreamLifecycleShadowReport) => void;
  /** @internal Host timer seam for deterministic stream-lifecycle tests. */
  setTimeoutFn?: typeof setTimeout;
  /** @internal Host timer seam for deterministic stream-lifecycle tests. */
  clearTimeoutFn?: typeof clearTimeout;
  traceSpanName?: string;
  traceAttributes?: Record<string, TraceAttributeValue>;
  /** @internal Trusted runtime observation step id for exact durable provenance. */
  runtimeObservationStepId?: string;
  /** @internal Trusted runtime observation message span id for this step. */
  runtimeObservationMessageSpanId?: string;
}

function withRuntimeStepMessageObservation(
  event: Record<string, unknown>,
  callbacks: ChatStreamCallbacks | undefined,
): Record<string, unknown> {
  if (
    callbacks?.runtimeObservationStepId === undefined ||
    callbacks.runtimeObservationMessageSpanId === undefined
  ) {
    return event;
  }
  switch (event.type) {
    case "text-delta":
    case "text-end":
    case "reasoning-start":
    case "reasoning-delta":
    case "reasoning-end":
      return {
        ...event,
        privateRuntimeObservation: {
          version: 1,
          kind: "step_message",
          stepId: callbacks.runtimeObservationStepId,
          messageSpanId: callbacks.runtimeObservationMessageSpanId,
        },
      };
    default:
      return event;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !isArray(value);
}

function normalizeToolInputString(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }

  return privateJsonStringify(input ?? null) ?? "null";
}

function tryParseToolInputObject(input: string): Record<string, unknown> | null {
  try {
    const parsed = privateJsonParse(stripLeadingEmptyObjectPlaceholder(input));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function summarizeProviderToolDebugValue(value: unknown): unknown {
  if (value instanceof Error) {
    return sanitizeSerializedError({
      name: value.name,
      message: value.message,
      stack: value.stack,
    });
  }

  if (typeof value === "string") {
    const safe = sanitizeUrlCredentials(value);
    return safe.length > 500 ? `${safe.slice(0, 500)}…` : safe;
  }

  return redactSensitive(value);
}

function resolveToolResultOutput(part: RuntimeStreamPart): unknown {
  if (!isRecord(part) || part.type !== "tool-result") {
    return undefined;
  }

  if ("output" in part) {
    return part.output;
  }

  if ("result" in part) {
    return part.result;
  }

  return undefined;
}

function logProviderToolPart(
  partType: "tool-result" | "tool-error",
  part: {
    toolCallId: string;
    toolName: string;
    providerExecuted?: boolean;
    dynamic?: boolean;
    output?: unknown;
    error?: unknown;
    input?: unknown;
    preliminary?: boolean;
    isError?: boolean;
  },
): void {
  if (!isAnyDebugEnabled({ get: getHostEnv })) {
    return;
  }

  if (part.providerExecuted !== true) {
    return;
  }

  if (part.toolName !== "web_search" && part.toolName !== "web_fetch") {
    return;
  }

  logger.debug("Provider tool stream part observed", {
    partType,
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    providerExecuted: part.providerExecuted,
    dynamic: part.dynamic,
    preliminary: part.preliminary,
    isError: part.isError,
    outputType: typeof part.output,
    errorType: typeof part.error,
    inputType: typeof part.input,
    output: summarizeProviderToolDebugValue(part.output),
    error: summarizeProviderToolDebugValue(part.error),
    input: summarizeProviderToolDebugValue(part.input),
  });
}

function hasStreamOutput(state: ChatStreamState): boolean {
  return state.accumulatedText.length > 0 || state.toolCalls.size > 0 ||
    state.toolResults.length > 0;
}

function shouldIgnoreLateProviderBodyReadError(state: ChatStreamState, error: unknown): boolean {
  return hasStreamOutput(state) && hasCompletedStepSignal(state.finishReason) &&
    isLateProviderBodyReadError(error);
}

async function readNextStreamPart(
  iterator: AsyncIterator<unknown>,
  state: ChatStreamState,
  abortSignal?: AbortSignal,
): Promise<IteratorResult<unknown>> {
  try {
    return await iterator.next();
  } catch (error) {
    throwIfAborted(abortSignal);
    const providerFailure = readRuntimeProviderStreamFailureCause(error);
    const streamError = providerFailure.found ? providerFailure.cause : error;
    if (!shouldIgnoreLateProviderBodyReadError(state, streamError)) {
      throw error;
    }

    logger.warn("Ignoring late provider body read error after completed stream step", {
      finishReason: state.finishReason,
      toolCallCount: state.toolCalls.size,
      toolResultCount: state.toolResults.length,
      textLength: state.accumulatedText.length,
      error: getStreamErrorMessage(streamError),
    });

    return { done: true, value: undefined };
  }
}

async function readNextStreamPartWithTimeout(
  iterator: AsyncIterator<unknown>,
  state: ChatStreamState,
  timeoutMs: number,
  setTimeoutFn: typeof setTimeout = setTimeout,
  clearTimeoutFn: typeof clearTimeout = clearTimeout,
  abortSignal?: AbortSignal,
  detachOnAbort = false,
): Promise<IteratorResult<unknown> | "timeout"> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const pending = createPrivateDeferred<IteratorResult<unknown> | "timeout">();
  try {
    void chainPrivatePromise(
      readNextStreamPart(iterator, state, abortSignal),
      pending.resolve,
      pending.reject,
    );
    timeoutId = setTimeoutFn(() => pending.resolve("timeout"), timeoutMs);
    return await (detachOnAbort ? awaitAbortable(pending.promise, abortSignal) : pending.promise);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeoutFn(timeoutId);
    }
  }
}

function requestStreamIteratorReturn(iterator: AsyncIterator<unknown>): void {
  const returnResult = iterator.return?.();
  if (!returnResult) {
    return;
  }

  void Promise.resolve(returnResult).catch((error) => {
    logger.warn("Runtime stream iterator return failed after local tool-call handoff", {
      error: getStreamErrorMessage(error),
    });
  });
}

export function createStreamState(): ChatStreamState {
  return {
    accumulatedText: "",
    reasoningParts: [],
    finishReason: null,
    toolCalls: createPrivateMap(),
    toolResults: [],
    suppressedToolCalls: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
}

/**
 * Process the model-runtime fullStream and emit SSE events.
 *
 * Stream parts map directly to our Data Stream Protocol SSE events:
 * - text-delta → text-delta SSE (with id and delta)
 * - tool-input-start → tool-input-start SSE
 * - tool-input-delta → tool-input-delta SSE
 * - tool-call → tool-input-available SSE (accumulated input)
 * - finish → captures finishReason and usage
 */
export interface RuntimeStreamSource {
  open(signal: AbortSignal): RuntimeStreamResult;
}

export function createRuntimeStreamSource(
  open: (signal: AbortSignal) => RuntimeStreamResult,
  exposedToolNames: readonly string[] = [],
  authorizedToolNames: readonly string[] = exposedToolNames,
): RuntimeStreamSource {
  const exposed = createPrivateSet(exposedToolNames);
  const authorized = createPrivateSet(authorizedToolNames);
  const aliases = createPrivateMap<string, string>();
  for (const name of exposed) {
    const bareName = platformMcpLegacyName(name);
    if (bareName !== name && !exposed.has(bareName) && !authorized.has(bareName)) {
      aliases.set(bareName, name);
    }
  }
  if (aliases.size === 0) return { open };

  const toolPartTypes = createPrivateSet([
    "tool-input-start",
    "tool-input-available",
    "tool-call",
    "tool-result",
    "tool-error",
  ]);
  // Resolve before status tracking and lifecycle admission so every mode sees
  // the same executable identity. Never expose a tool absent from this step.
  return {
    open(signal) {
      const result = open(signal);
      return {
        ...result,
        fullStream: (async function* () {
          for await (const part of getPrivateAsyncIterator(result.fullStream)) {
            if (
              part !== null && typeof part === "object" && "type" in part &&
              typeof part.type === "string" && toolPartTypes.has(part.type) && "toolName" in part &&
              typeof part.toolName === "string" &&
              !("providerExecuted" in part && part.providerExecuted === true)
            ) {
              const canonicalName = aliases.get(part.toolName);
              if (canonicalName !== undefined) {
                yield { ...part, toolName: canonicalName };
                continue;
              }
            }
            yield part;
          }
        })(),
      };
    },
  };
}

export function isRuntimeStreamSource(
  value: RuntimeStreamResult | RuntimeStreamSource,
): value is RuntimeStreamSource {
  return typeof value === "object" && value !== null &&
    "open" in value && typeof value.open === "function";
}

export function resolveRuntimeLifecyclePolicy(
  callbacks?: ChatStreamCallbacks,
): StreamLifecyclePolicy {
  const compatibility: Partial<StreamLifecyclePolicy> = {
    ...(callbacks?.streamIdleTimeoutMs === undefined ? {} : {
      firstProgressTimeoutMs: callbacks.streamIdleTimeoutMs,
      semanticIdleTimeoutMs: callbacks.streamIdleTimeoutMs,
    }),
    ...(callbacks?.localToolInputIdleTimeoutMs === undefined
      ? {}
      : { toolInputIdleTimeoutMs: callbacks.localToolInputIdleTimeoutMs }),
  };
  return resolveStreamLifecyclePolicy({
    ...compatibility,
    ...callbacks?.streamLifecyclePolicy,
    ...(callbacks?.requireProviderFinish ? { requireProviderFinish: true } : {}),
    ...(callbacks?.streamRequiresFinish ? { streamRequiresFinish: true } : {}),
  });
}

function wrapLegacyRuntimeStreamResult(
  result: RuntimeStreamResult,
): RuntimeStreamResult {
  return {
    ...result,
    fullStream: withToolInputStatusTransitions(result.fullStream),
  };
}

function readTraceAttributeString(
  attributes: Record<string, TraceAttributeValue> | undefined,
  key: string,
): string | undefined {
  const value = attributes?.[key];
  return typeof value === "string" ? value : undefined;
}

function finalToolResultIds(state: ChatStreamState): Set<string> {
  const ids = createPrivateSet<string>();
  for (let index = 0; index < state.toolResults.length; index++) {
    if (!hasOwn(state.toolResults, index)) continue;
    const result = state.toolResults[index]!;
    if (result.preliminary !== true) ids.add(result.toolCallId);
  }
  return ids;
}

function finalizeActiveUnresolvedProviderToolCalls(
  state: ChatStreamState,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
): void {
  const terminalToolCallIds = finalToolResultIds(state);

  for (const toolCall of state.toolCalls.values()) {
    if (
      toolCall.providerExecuted !== true || toolCall.inputAvailable !== true ||
      terminalToolCallIds.has(toolCall.id)
    ) {
      continue;
    }
    sendSSE(controller, encoder, {
      type: "tool-output-error",
      toolCallId: toolCall.id,
      errorText:
        `Provider-executed tool "${toolCall.name}" returned no result before the model turn ended.`,
      providerExecuted: true,
      ...(toolCall.dynamic ? { dynamic: true } : {}),
    });
  }
}

// Keep provider progress, retries and shadow comparisons on the original
// deltas. Only delivered text becomes part of the assistant message.
function createTextDelivery(
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  callbacks: ChatStreamCallbacks | undefined,
) {
  const filter = callbacks?.filterPII
    ? createStreamingPIIFilter(callbacks.structuredOutput)
    : undefined;
  let delivered = "";
  let id: string | undefined;
  function emit(delta: string) {
    if (filter && !delta) return;
    if (filter) delivered += delta;
    sendSSE(
      controller,
      encoder,
      withRuntimeStepMessageObservation({
        type: "text-delta",
        id,
        delta,
      }, callbacks),
    );
    callbacks?.onChunk?.(delta);
  }
  return {
    write(partId: string | undefined, text: string) {
      id = partId;
      emit(filter ? filter.push(text) : text);
    },
    flush() {
      if (filter) emit(filter.flush());
    },
    commit(state: ChatStreamState) {
      if (filter) state.accumulatedText = delivered;
    },
  };
}

// Reasoning is masked per segment like answer text. Provider progress, shadow
// comparisons and the signed provider blocks used for replay keep the original
// deltas; only the delivered copy becomes part of the assistant message.
function createReasoningDelivery(
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  callbacks: ChatStreamCallbacks | undefined,
) {
  if (!callbacks?.filterPII) return undefined;
  const delivered = createPrivateMap<string, string>();
  const received = createPrivateMap<string, string>();
  let active: { id: string; filter: ReturnType<typeof createStreamingPIIFilter> } | undefined;
  function emit(id: string, delta: string) {
    if (!delta) return;
    delivered.set(id, (delivered.get(id) ?? "") + delta);
    sendSSE(
      controller,
      encoder,
      withRuntimeStepMessageObservation({ type: "reasoning-delta", id, delta }, callbacks),
    );
  }
  function flush() {
    if (!active) return;
    const { id, filter } = active;
    active = undefined;
    emit(id, filter.flush());
  }
  return {
    write(id: string, text: string) {
      if (active?.id !== id) flush();
      active ??= { id, filter: createStreamingPIIFilter() };
      received.set(id, (received.get(id) ?? "") + text);
      emit(id, active.filter.push(text));
    },
    flush,
    // A provider signature covers the original text only, so a segment whose
    // text masking changed is delivered and saved without it.
    keepsSignature(id: string) {
      return (delivered.get(id) ?? "") === (received.get(id) ?? "");
    },
    commit(state: ChatStreamState) {
      for (let index = 0; index < state.reasoningParts.length; index++) {
        if (!hasOwn(state.reasoningParts, index)) continue;
        const part = state.reasoningParts[index]!;
        const text = delivered.get(part.id) ?? "";
        if (text !== part.text) delete part.signature;
        part.text = text;
      }
    },
  };
}

async function processActiveStream(
  source: RuntimeStreamSource,
  state: ChatStreamState,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  textPartId: string | undefined,
  callbacks: ChatStreamCallbacks | undefined,
  abortSignal: AbortSignal | undefined,
  firstTokenTiming: StreamFirstTokenTiming,
): Promise<void> {
  const delivery = createTextDelivery(controller, encoder, callbacks);
  const reasoning = createReasoningDelivery(controller, encoder, callbacks);
  const baseAdapter = createRuntimeStreamProviderAdapter({
    open: (signal) => source.open(signal).fullStream,
    options: {
      availableToolNames: callbacks?.availableToolNames
        ? createPrivateSet(callbacks.availableToolNames)
        : null,
      providerExecutedToolNames: createPrivateSet(
        callbacks?.providerExecutedToolNames ?? [],
      ),
      dynamicToolNames: createPrivateSet(callbacks?.dynamicToolNames ?? []),
    },
  });
  const adapter: typeof baseAdapter = {
    ...baseAdapter,
    decode(part, snapshot) {
      // The raw provider-part boundary. Lifecycle frames come after decoding,
      // and parts such as response metadata or an error that settles the
      // outcome yield no frame at all, so the first chunk has to be taken here
      // to keep the attribute's meaning the same as in legacy mode.
      firstTokenTiming.noteChunk();
      try {
        return baseAdapter.decode(part, snapshot);
      } catch (error) {
        throw createRuntimeProviderStreamFailure(error);
      }
    },
    classifyError(error, snapshot) {
      const providerFailure = readRuntimeProviderStreamFailureCause(error);
      if (providerFailure.found) {
        return baseAdapter.classifyError(providerFailure.cause, snapshot);
      }
      return {
        code: "PROVIDER_STREAM_ERROR",
        publicMessage: resolveRuntimeFallbackErrorMessage(error),
        retryable: true,
        terminal: false,
      };
    },
  };
  const run = runStreamLifecycle({
    provider: adapter,
    policy: resolveRuntimeLifecyclePolicy(callbacks),
    cancellations: abortSignal ? [{ source: "runtime", signal: abortSignal }] : [],
    observer: createStreamLifecycleObserver({
      provider: readTraceAttributeString(
        callbacks?.traceAttributes,
        "gen_ai.provider.name",
      ),
      model: readTraceAttributeString(callbacks?.traceAttributes, "gen_ai.response.model") ??
        readTraceAttributeString(callbacks?.traceAttributes, "gen_ai.request.model"),
      mode: "active",
    }),
  });
  const live = createStreamLifecycleLiveAdapter({
    textPartId,
    privateToolCallAdmissions: isToolCallOccurrenceScopeEnabled(),
  });
  const toolOccurrences = createPrivateMap<string, { id: string }>();
  const resolveActiveToolDisplay = createToolDisplayResolver(callbacks);
  let deliveryError: unknown;
  let streamOutcome!: StreamOutcome;
  try {
    for await (const frame of getPrivateAsyncIterator(run.frames)) {
      // An empty delta is not a generated token, matching both legacy branches
      // and the reducer's own semantic-progress check.
      if (
        frame.class === "semantic" &&
        (frame.event.type === "text_content" || frame.event.type === "reasoning_content") &&
        frame.event.delta.length > 0
      ) {
        firstTokenTiming.noteToken();
      }
      if (frame.class === "semantic" && frame.event.type === "usage") {
        callbacks?.onUsage?.(toLegacyRuntimeUsage(frame.event.usage));
      }
      const events = live.encode(frame);
      for (let index = 0; index < events.length; index++) {
        if (hasOwn(events, index)) {
          const event = events[index]!;
          if (reasoning && event.type === "reasoning-delta") {
            reasoning.write(event.id, event.delta);
            continue;
          }
          // Only a segment boundary settles held reasoning: tool results and
          // status data can arrive while a segment is still open.
          if (event.type === "reasoning-start" || event.type === "reasoning-end") {
            reasoning?.flush();
          }
          if (event.type === "text-delta") {
            delivery.write(event.id, event.delta);
            continue;
          }
          if (event.type === "text-end") delivery.flush();
          if (
            event.type === "reasoning-end" && event.signature !== undefined &&
            reasoning?.keepsSignature(event.id) === false
          ) {
            sendSSE(
              controller,
              encoder,
              withRuntimeStepMessageObservation({
                type: "reasoning-end",
                id: event.id,
                ...(event.redactedData ? { redactedData: event.redactedData } : {}),
              }, callbacks),
            );
            continue;
          }
          let occurrenceId: string | undefined;
          if (
            event.type === "tool-input-start" &&
            !("privateObservedToolResult" in event && event.privateObservedToolResult === true)
          ) {
            const call = { id: event.toolCallId };
            occurrenceId = introduceToolCallOccurrence(call);
            if (occurrenceId) toolOccurrences.set(call.id, call);
          }
          sendSSE(
            controller,
            encoder,
            withRuntimeStepMessageObservation(
              withToolDisplay(
                occurrenceId ? { ...event, privateToolCallOccurrenceId: occurrenceId } : event,
                resolveActiveToolDisplay,
              ),
              callbacks,
            ),
          );
        }
      }
    }
  } catch (error) {
    // A delivery failure is the primary run-finalization error. The
    // consumer_stopped Stream Outcome recorded below is secondary cleanup
    // evidence and must never replace it.
    deliveryError = error;
    throw error;
  } finally {
    streamOutcome = await run.outcome;
    state.streamOutcome = streamOutcome;
    if (deliveryError === undefined) {
      applyLifecycleSnapshotToChatStreamState(state, streamOutcome.snapshot);
      reasoning?.flush();
      reasoning?.commit(state);
      delivery.flush();
      delivery.commit(state);
      for (const call of state.toolCalls.values()) {
        retainToolCallOccurrence(toolOccurrences.get(call.id), call);
      }
      finalizeActiveUnresolvedProviderToolCalls(state, controller, encoder);
    }
  }
  if (streamOutcome.status === "failed") {
    const failure = new StreamLifecycleFailure(streamOutcome.error);
    // Diagnostics name the same cause in every lifecycle mode. It stays off
    // the error object, so the public message and classification are unchanged.
    const thrown = readStreamOutcomeFailureCause(streamOutcome);
    if (thrown.found) {
      const providerFailure = readRuntimeProviderStreamFailureCause(thrown.cause);
      recordStreamFailureDiagnosticCause(
        failure,
        providerFailure.found ? providerFailure.cause : thrown.cause,
      );
    }
    throw failure;
  }
  if (streamOutcome.status === "cancelled" && abortSignal?.aborted) {
    throw abortSignal.reason;
  }
}

interface ProcessStreamInternals {
  createShadow: typeof createStreamLifecycleShadow;
}

const defaultProcessStreamInternals: ProcessStreamInternals = {
  createShadow: createStreamLifecycleShadow,
};

export function processStream(
  result: RuntimeStreamResult | RuntimeStreamSource,
  state: ChatStreamState,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  textPartId: string | undefined,
  callbacks?: ChatStreamCallbacks,
  abortSignal?: AbortSignal,
): Promise<void> {
  return processStreamInternal(
    result,
    state,
    controller,
    encoder,
    textPartId,
    callbacks,
    abortSignal,
    defaultProcessStreamInternals,
  );
}

export function processStreamInternal(
  resultOrSource: RuntimeStreamResult | RuntimeStreamSource,
  state: ChatStreamState,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
  textPartId: string | undefined,
  callbacks: ChatStreamCallbacks | undefined,
  abortSignal: AbortSignal | undefined,
  internals: ProcessStreamInternals,
): Promise<void> {
  const traceAttributes = {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.stream": true,
    ...(callbacks?.traceAttributes ?? {}),
  };
  const traceSpanName = callbacks?.traceSpanName ?? "agent.runtime.processStream";
  // Started before the stream is opened, so the timing covers the request head
  // as well as the model's own generation delay.
  const firstTokenTiming = createStreamFirstTokenTiming();

  if (callbacks?.streamLifecycleMode === "active") {
    if (!isRuntimeStreamSource(resultOrSource)) {
      return Promise.reject(
        new TypeError("Active stream lifecycle mode requires a RuntimeStreamSource"),
      );
    }
    return withSpan(
      traceSpanName,
      () =>
        processActiveStream(
          resultOrSource,
          state,
          controller,
          encoder,
          textPartId,
          callbacks,
          abortSignal,
          firstTokenTiming,
        ),
      traceAttributes,
      { kind: SpanKind.CLIENT },
    );
  }

  // Legacy streams expect status parts from the provider wrappers, but the
  // extensions emit raw streams, so the legacy compatibility boundary adds the
  // wrapper for source-opened streams only; pre-opened results stay unwrapped.
  const requiredFinishPolicy = callbacks?.streamRequiresFinish
    ? resolveRuntimeLifecyclePolicy(callbacks)
    : undefined;
  // The budget runs from the provider's last part, not from the stream start: a
  // healthy call that keeps streaming past it must not be cut off and failed
  // while the gateway completes it. A stream that goes quiet still fails.
  let requiredFinishDeadline = requiredFinishPolicy
    ? requiredFinishPolicy.clock.nowMs() + requiredFinishPolicy.attemptTimeoutMs
    : undefined;
  const result = isRuntimeStreamSource(resultOrSource)
    ? wrapLegacyRuntimeStreamResult(
      resultOrSource.open(abortSignal ?? new AbortController().signal),
    )
    : resultOrSource;

  const process = async () => {
    let eventCount = 0;
    let shadowLifecycle = callbacks?.streamLifecycleMode === "shadow"
      ? internals.createShadow({
        availableToolNames: callbacks?.availableToolNames ?? null,
        providerExecutedToolNames: callbacks?.providerExecutedToolNames ?? [],
        dynamicToolNames: callbacks?.dynamicToolNames ?? [],
      })
      : null;
    let shadowLifecycleFailed = false;
    const delivery = createTextDelivery(controller, encoder, callbacks);
    const reasoning = createReasoningDelivery(controller, encoder, callbacks);
    let textOpen = false;
    let activeTextPartId: string | undefined;
    let nextTextSegmentIndex = 0;
    let activeReasoningId: string | null = null;
    const reasoningParts = createPrivateMap<string, StreamingReasoningPart>();
    let shouldStopForCommittedLocalToolCall = false;
    let sawProviderFinishPart = false;
    let hasActiveLocalToolInput = false;
    const providerExecutedToolNames = createPrivateSet(callbacks?.providerExecutedToolNames ?? []);
    const dynamicToolNames = createPrivateSet(callbacks?.dynamicToolNames ?? []);
    const isDynamic = (toolName: string) =>
      dynamicToolNames.has(toolName) || isDynamicTool(toolName);
    const resolveToolDisplay = createToolDisplayResolver(callbacks);
    const availableToolNames = callbacks?.availableToolNames
      ? createPrivateSet(callbacks.availableToolNames)
      : null;
    const suppressedToolCallIds = createPrivateSet<string>();
    // Provider-executed calls whose input completed but whose result has not
    // arrived yet. While any is outstanding the local-tool commit grace must not
    // truncate the stream: the provider result can arrive after a separate HTTP
    // continuation.
    const pendingProviderExecutedToolCallIds = createPrivateSet<string>();

    const isUnavailableTool = (toolName: string) =>
      availableToolNames !== null && !availableToolNames.has(toolName);

    const suppressToolCall = (toolCallId: string | undefined, toolName: string) => {
      if (!toolCallId || suppressedToolCallIds.has(toolCallId)) {
        return;
      }
      suppressedToolCallIds.add(toolCallId);
      pendingProviderExecutedToolCallIds.delete(toolCallId);
      pushPrivateArray(state.suppressedToolCalls, { id: toolCallId, name: toolName });
    };

    /**
     * Record a provider-executed call as outstanding.
     *
     * Only call this where the tool call reaches `inputAvailable: true`. That
     * keeps the invariant `id ∈ pending ⟹ toolCalls.get(id).inputAvailable`, so
     * `finalizeUnresolvedProviderToolCalls` always drains the set. Tracking a
     * call whose input never completed (or one already suppressed, which no
     * later part will resolve) would leave an id nothing removes, disabling the
     * local-tool commit grace for the rest of the step.
     */
    const trackProviderExecutedToolCall = (
      toolCallId: string | undefined,
      providerExecuted?: boolean,
    ) => {
      if (
        !toolCallId || providerExecuted !== true || suppressedToolCallIds.has(toolCallId)
      ) {
        return;
      }
      pendingProviderExecutedToolCallIds.add(toolCallId);
    };

    /**
     * Close out provider-executed calls the provider never resolved.
     *
     * Without a terminal event the call stays `input-available` forever: the UI
     * card spins and persistence judges the part incomplete and drops it.
     * Emitting an error is honest: there genuinely is no content.
     *
     * The synthesized event is stream-only on purpose. Recording it in
     * `state.toolResults` would make the runtime believe the provider answered:
     * `shouldContinueAfterStreamStep()` would flip to true and bill another
     * model call per unresolved call, and the fabricated result would be
     * persisted into model history. The runtime keeps its unchanged view (no
     * result arrived) while the client still gets a terminal part.
     */
    const finalizeUnresolvedProviderToolCalls = () => {
      if (pendingProviderExecutedToolCallIds.size === 0) {
        return;
      }

      // Ignore any preliminary entries carried in from an older stream state.
      // They are progress, not proof that the provider answered.
      const terminalToolCallIds = finalToolResultIds(state);

      for (const toolCall of state.toolCalls.values()) {
        if (!pendingProviderExecutedToolCallIds.has(toolCall.id)) continue;
        if (toolCall.providerExecuted !== true || toolCall.inputAvailable !== true) continue;
        if (terminalToolCallIds.has(toolCall.id)) continue;
        if (suppressedToolCallIds.has(toolCall.id)) continue;

        sendSSE(controller, encoder, {
          type: "tool-output-error",
          toolCallId: toolCall.id,
          errorText:
            `Provider-executed tool "${toolCall.name}" returned no result before the model turn ended.`,
          providerExecuted: true,
          ...(toolCall.dynamic ? { dynamic: true } : {}),
        });
      }

      pendingProviderExecutedToolCallIds.clear();
    };

    const resolveProviderExecuted = (toolName: string, providerExecuted?: boolean) =>
      providerExecuted ?? (providerExecutedToolNames.has(toolName) ? true : undefined);

    const normalizeReasoningId = (part: { id?: string }) =>
      typeof part.id === "string" && part.id.length > 0 ? part.id : "reasoning";

    const openTextSegment = () => {
      if (textOpen) {
        return;
      }

      textOpen = true;
      activeTextPartId = textPartId === undefined || nextTextSegmentIndex === 0
        ? textPartId
        : `${textPartId}:${nextTextSegmentIndex}`;
      nextTextSegmentIndex += 1;
      sendSSE(
        controller,
        encoder,
        withRuntimeStepMessageObservation({
          type: "text-start",
          id: activeTextPartId,
        }, callbacks),
      );
    };

    const closeTextSegment = () => {
      if (!textOpen) {
        return;
      }

      delivery.flush();
      textOpen = false;
      sendSSE(
        controller,
        encoder,
        withRuntimeStepMessageObservation({
          type: "text-end",
          id: activeTextPartId,
        }, callbacks),
      );
      activeTextPartId = undefined;
    };

    const openReasoningSegment = (reasoningId: string) => {
      if (activeReasoningId === reasoningId) {
        return;
      }

      if (activeReasoningId !== null) {
        reasoning?.flush();
        sendSSE(
          controller,
          encoder,
          withRuntimeStepMessageObservation({
            type: "reasoning-end",
            id: activeReasoningId,
          }, callbacks),
        );
      }

      activeReasoningId = reasoningId;
      if (!reasoningParts.has(reasoningId)) {
        const part = { __proto__: null, id: reasoningId, text: "" };
        reasoningParts.set(reasoningId, part);
        pushPrivateArray(state.reasoningParts, part);
      }
      sendSSE(
        controller,
        encoder,
        withRuntimeStepMessageObservation({
          type: "reasoning-start",
          id: reasoningId,
        }, callbacks),
      );
    };

    const closeReasoningSegment = () => {
      if (activeReasoningId === null) {
        return;
      }

      const reasoningPart = reasoningParts.get(activeReasoningId);
      reasoning?.flush();
      sendSSE(
        controller,
        encoder,
        withRuntimeStepMessageObservation({
          type: "reasoning-end",
          id: activeReasoningId,
          ...(reasoningPart?.signature && reasoning?.keepsSignature(activeReasoningId) !== false
            ? { signature: reasoningPart.signature }
            : {}),
          ...(reasoningPart?.redactedData ? { redactedData: reasoningPart.redactedData } : {}),
        }, callbacks),
      );
      activeReasoningId = null;
    };

    const commitParseablePendingToolInputs = () => {
      for (const tc of state.toolCalls.values()) {
        if (tc.inputAvailable === true || tc.providerExecuted === true) {
          continue;
        }
        // A bare empty-object placeholder (`""` or `"{}"` after stripping
        // transient prefixes) is provisional streamed input that never
        // finalized into a real `tool-call`/`tool-input-end`. Committing it
        // would mark `inputAvailable: true` and execute the tool with empty
        // args. Leave it provisional so the runtime can recover by re-calling
        // the model instead of executing a placeholder.
        const stripped = stripLeadingEmptyObjectPlaceholder(tc.arguments);
        if (stripped === "" || stripped === "{}") {
          continue;
        }
        const parsedInput = tryParseToolInputObject(tc.arguments);
        if (!parsedInput) {
          continue;
        }
        tc.inputAvailable = true;
        const dynamic = tc.dynamic ?? isDynamic(tc.name);
        if (dynamic) {
          tc.dynamic = true;
        }
        announceToolInputStart(tc);
        sendSSE(controller, encoder, {
          type: "tool-input-available",
          toolCallId: tc.id,
          toolName: tc.name,
          input: parsedInput,
          ...(tc.providerExecuted !== undefined ? { providerExecuted: tc.providerExecuted } : {}),
          ...(dynamic ? { dynamic: true } : {}),
        });
        shouldStopForCommittedLocalToolCall = true;
      }
    };

    const announceToolInputStart = (toolCall: StreamingToolCall) => {
      announceStreamedToolCallInput(controller, encoder, toolCall, isDynamic, resolveToolDisplay);
    };

    const ensureToolLifecycle = (part: {
      toolCallId: string;
      toolName: string;
      input?: unknown;
      providerExecuted?: boolean;
      dynamic?: boolean;
    }) => {
      const dynamic = part.dynamic ?? isDynamic(part.toolName);
      const providerExecuted = resolveProviderExecuted(part.toolName, part.providerExecuted);
      const existing = state.toolCalls.get(part.toolCallId);

      if (!existing) {
        const normalizedInput = parseToolInputObject(part.input);
        const observationOnly = isToolCallOccurrenceScopeEnabled();
        state.toolCalls.set(part.toolCallId, {
          id: part.toolCallId,
          name: part.toolName,
          arguments: normalizeToolInputString(part.input),
          inputAvailable: true,
          ...(providerExecuted !== undefined ? { providerExecuted } : {}),
          ...(dynamic ? { dynamic: true } : {}),
          inputAnnounced: true,
        });
        const display = resolveToolDisplay(part.toolName);
        sendSSE(controller, encoder, {
          type: "tool-input-start",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          ...(display ? { display } : {}),
          ...(observationOnly
            ? {
              privateObservedToolResult: true,
              ...(providerExecuted !== undefined ? { providerExecuted } : {}),
            }
            : {}),
          ...(dynamic ? { dynamic: true } : {}),
        });
        sendSSE(controller, encoder, {
          type: "tool-input-available",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: normalizedInput,
          ...(providerExecuted !== undefined ? { providerExecuted } : {}),
          ...(dynamic ? { dynamic: true } : {}),
        });
        return;
      }

      if (existing.inputAvailable) {
        return;
      }

      const resolvedArguments = part.input !== undefined
        ? mergeToolCallInput(existing.arguments, normalizeToolInputString(part.input))
        : existing.arguments;
      const resolvedInput = parseToolInputObject(resolvedArguments);
      existing.arguments = resolvedArguments;
      existing.inputAvailable = true;
      if (providerExecuted !== undefined) {
        existing.providerExecuted = providerExecuted;
      }
      if (dynamic) {
        existing.dynamic = true;
      }

      announceToolInputStart(existing);
      sendSSE(controller, encoder, {
        type: "tool-input-available",
        toolCallId: part.toolCallId,
        toolName: existing.name,
        input: resolvedInput,
        ...(existing.providerExecuted !== undefined
          ? { providerExecuted: existing.providerExecuted }
          : {}),
        ...(existing.dynamic ? { dynamic: true } : {}),
      });
    };

    throwIfAborted(abortSignal);

    // Terminal events for unresolved provider-executed calls must reach the
    // client even when the stream aborts or throws, so the finalizer runs in a
    // `finally`. It runs after the shadow compare so a synthesized event can
    // never perturb the legacy-vs-reducer snapshot the rollout gate reads.
    const streamIterator = getPrivateAsyncIterator(result.fullStream);
    let streamIteratorReturned = false;
    /** Release the upstream iterator exactly once, whichever exit is taken. */
    const returnStreamIteratorOnce = () => {
      if (streamIteratorReturned) {
        return;
      }
      streamIteratorReturned = true;
      requestStreamIteratorReturn(streamIterator);
    };

    // Host-owned model stream budgets apply to the legacy loop as well as the
    // active lifecycle runner. Without overrides these equal the historical
    // 60s first-output and 15s output-idle defaults.
    const idlePolicy = resolveRuntimeLifecyclePolicy(callbacks);
    const streamStartedAt = idlePolicy.clock.nowMs();
    let lastSemanticProgressAt = streamStartedAt;
    const noteSemanticProgress = () => {
      lastSemanticProgressAt = idlePolicy.clock.nowMs();
    };
    let lastToolProgressAt = streamStartedAt;
    const noteToolProgress = () => {
      noteSemanticProgress();
      lastToolProgressAt = lastSemanticProgressAt;
    };
    // Metadata and empty reasoning delimiters must not grant a fresh budget.
    const readUntilDeadline = (deadline: number) => {
      const remaining = deadline - idlePolicy.clock.nowMs();
      if (remaining <= 0) return Promise.resolve("timeout" as const);
      return readNextStreamPartWithTimeout(
        streamIterator,
        state,
        Math.ceil(remaining),
        callbacks?.setTimeoutFn,
        callbacks?.clearTimeoutFn,
        abortSignal,
      );
    };
    try {
      while (true) {
        // A pending provider-executed call outranks the local commit grace: its
        // result can arrive on a later provider continuation request. This picks
        // a longer timeout only. It must not change what a timeout *means*, so
        // the finish-reason classification below stays on the ungated flag.
        const shouldStopForCommittedLocalToolCallNow = shouldStopForCommittedLocalToolCall &&
          pendingProviderExecutedToolCallIds.size === 0 &&
          (!callbacks?.requireProviderFinish || sawProviderFinishPart);
        // Persisted reasoning is semantic progress, as the timeout classification
        // below already treats it, so it moves the stream onto the idle budget.
        const hasSemanticProgress = hasStreamOutput(state) ||
          somePrivateArray(state.reasoningParts, isPersistedReasoningPart);
        const shouldStopForIdleOutput = !hasActiveLocalToolInput &&
          !shouldStopForCommittedLocalToolCallNow && hasSemanticProgress;
        const shouldStopForIdleStart = !hasActiveLocalToolInput &&
          !shouldStopForCommittedLocalToolCallNow && !hasSemanticProgress;
        // A timeout means "the turn is over" only when nothing local is in flight
        // and nothing local was committed. Classifying a committed local tool call
        // as "stop" makes shouldContinueAfterStreamStep() bail, so the tool never
        // executes and its card is stranded at input-available.
        const wouldTimeOutIdle = !hasActiveLocalToolInput && !shouldStopForCommittedLocalToolCall;
        const remainingFinishWait = requiredFinishDeadline === undefined
          ? undefined
          : requiredFinishDeadline - requiredFinishPolicy!.clock.nowMs();
        if (
          !sawProviderFinishPart && remainingFinishWait !== undefined && remainingFinishWait <= 0
        ) {
          throw createRuntimeProviderStreamFailure(
            new Error("Provider stream exceeded required finish deadline"),
          );
        }
        // Hosted streams wait for terminal metadata within the provider deadline and
        // caller signal, rather than the short local-model compatibility idle windows.
        const next = callbacks?.streamRequiresFinish && !sawProviderFinishPart
          ? await readNextStreamPartWithTimeout(
            streamIterator,
            state,
            remainingFinishWait!,
            callbacks?.setTimeoutFn,
            callbacks?.clearTimeoutFn,
            abortSignal,
            true,
          )
          : hasActiveLocalToolInput
          ? await readUntilDeadline(
            lastToolProgressAt +
              (callbacks?.localToolInputIdleTimeoutMs ?? LOCAL_TOOL_INPUT_IDLE_MS),
          )
          : shouldStopForCommittedLocalToolCallNow
          ? await readUntilDeadline(
            lastToolProgressAt +
              (callbacks?.localToolCommitGraceMs ?? LOCAL_TOOL_COMMIT_GRACE_MS),
          )
          : shouldStopForIdleOutput
          ? await readUntilDeadline(
            lastSemanticProgressAt + idlePolicy.semanticIdleTimeoutMs,
          )
          : shouldStopForIdleStart
          ? await readUntilDeadline(streamStartedAt + idlePolicy.firstProgressTimeoutMs)
          : await readNextStreamPart(streamIterator, state, abortSignal);
        throwIfAborted(abortSignal);
        if (next === "timeout") {
          if (callbacks?.streamRequiresFinish && !sawProviderFinishPart) {
            throw createRuntimeProviderStreamFailure(
              new Error("Provider stream exceeded required finish deadline"),
            );
          }
          if (
            wouldTimeOutIdle && !sawProviderFinishPart && !hasStreamOutput(state) &&
            !somePrivateArray(state.reasoningParts, isPersistedReasoningPart)
          ) {
            throw createRuntimeProviderStreamFailure(new ProviderFirstProgressTimeoutError());
          }
          if (
            callbacks?.requireProviderFinish && !sawProviderFinishPart &&
            somePrivateArray(
              [...state.toolCalls.values()],
              (toolCall) => toolCall.inputAvailable === true && toolCall.providerExecuted !== true,
            )
          ) {
            throw createRuntimeProviderStreamFailure(
              new Error("Provider stream timed out before required tool continuation metadata"),
            );
          }
          state.finishReason ??= wouldTimeOutIdle ? "stop" : "tool-calls";
          returnStreamIteratorOnce();
          break;
        }
        if (next.done) {
          if (callbacks?.streamRequiresFinish && !sawProviderFinishPart) {
            throw createRuntimeProviderStreamFailure(
              Object.assign(new Error("Provider stream ended before required finish"), {
                retryable: true,
              }),
            );
          }
          if (
            callbacks?.requireProviderFinish && !sawProviderFinishPart &&
            somePrivateArray(
              [...state.toolCalls.values()],
              (toolCall) => toolCall.inputAvailable === true && toolCall.providerExecuted !== true,
            )
          ) {
            throw createRuntimeProviderStreamFailure(
              new Error("Provider stream ended before required tool continuation metadata"),
            );
          }
          break;
        }

        const part = next.value;
        throwIfAborted(abortSignal);
        // A tool-input status part is synthesized locally on a timer, so it is
        // not provider activity and must not keep a stalled stream alive.
        if (
          requiredFinishPolicy &&
          !(isRecord(part) && part.type === TOOL_CALL_STATUS_PART_TYPE)
        ) {
          requiredFinishDeadline = requiredFinishPolicy.clock.nowMs() +
            requiredFinishPolicy.attemptTimeoutMs;
        }
        try {
          shadowLifecycle?.observePart(part);
        } catch {
          shadowLifecycleFailed = true;
          shadowLifecycle = null;
        }
        eventCount++;
        firstTokenTiming.noteChunk();

        if (!isRecord(part) || typeof part.type !== "string") {
          continue;
        }

        const typedPart = part as RuntimeStreamPart;

        // A tool input status names a call whose `tool-input-start` is still
        // buffered: the start is withheld until the call commits, and a
        // suppressed call never reaches the client at all. Forwarding the
        // status regardless made it the only trace of a call the stream then
        // abandoned — a durable TOOL_CALL_STATUS_CHANGED with no
        // TOOL_CALL_START, TOOL_CALL_ARGS, TOOL_CALL_END or TOOL_CALL_RESULT
        // beside it (veryfront-issue-inbox#5954). Hold it on the call instead
        // and let `announceStreamedToolCallInput` replay it, so a status never
        // precedes the call it describes and a call that never surfaces
        // reports no status either.
        if (typedPart.type === TOOL_CALL_STATUS_PART_TYPE) {
          const inputStatus = readToolCallInputStatus(typedPart);
          if (!inputStatus || suppressedToolCallIds.has(inputStatus.toolCallId)) {
            continue;
          }
          const trackedToolCall = state.toolCalls.get(inputStatus.toolCallId);
          if (!trackedToolCall) {
            continue;
          }
          if (trackedToolCall.inputAnnounced !== true) {
            trackedToolCall.pendingInputStatus = {
              toolCallName: inputStatus.toolCallName,
              status: inputStatus.status,
            };
            continue;
          }
          sendToolCallInputStatus(
            controller,
            encoder,
            inputStatus.toolCallId,
            inputStatus,
          );
          continue;
        }

        if (typedPart.type.startsWith("data-")) {
          sendSSE(controller, encoder, {
            type: typedPart.type,
            data: "data" in typedPart ? typedPart.data : undefined,
          });
          continue;
        }

        switch (typedPart.type) {
          case "text-delta": {
            closeReasoningSegment();
            openTextSegment();
            state.accumulatedText += typedPart.text;
            if (typedPart.text.length > 0) {
              noteSemanticProgress();
              firstTokenTiming.noteToken();
            }
            delivery.write(activeTextPartId, typedPart.text);
            break;
          }

          case "reasoning-start": {
            closeTextSegment();
            openReasoningSegment(normalizeReasoningId(typedPart));
            break;
          }

          case "reasoning-delta": {
            closeTextSegment();
            const reasoningId = normalizeReasoningId(typedPart);
            openReasoningSegment(reasoningId);
            const reasoningPart = reasoningParts.get(reasoningId);
            // A reasoning token is a generated token the caller waits for, so
            // it opens the time to first token even when no text follows.
            if (typeof typedPart.delta === "string" && typedPart.delta.length > 0) {
              firstTokenTiming.noteToken();
            }
            if (reasoningPart) {
              reasoningPart.text += typeof typedPart.delta === "string" ? typedPart.delta : "";
              if (typeof typedPart.delta === "string" && typedPart.delta.length > 0) {
                noteSemanticProgress();
              }
            }
            const delta = typeof typedPart.delta === "string" ? typedPart.delta : "";
            if (reasoning) {
              reasoning.write(reasoningId, delta);
              break;
            }
            sendSSE(
              controller,
              encoder,
              withRuntimeStepMessageObservation({
                type: "reasoning-delta",
                id: reasoningId,
                delta,
              }, callbacks),
            );
            break;
          }

          case "reasoning-end": {
            closeTextSegment();
            if (activeReasoningId === null) {
              activeReasoningId = normalizeReasoningId(typedPart);
            }
            const reasoningPart = reasoningParts.get(activeReasoningId);
            if (reasoningPart) {
              if (typeof typedPart.signature === "string") {
                if (
                  typedPart.signature.length > 0 && reasoningPart.signature !== typedPart.signature
                ) {
                  noteSemanticProgress();
                }
                reasoningPart.signature = typedPart.signature;
              }
              if (typeof typedPart.redactedData === "string") {
                if (
                  typedPart.redactedData.length > 0 &&
                  reasoningPart.redactedData !== typedPart.redactedData
                ) {
                  noteSemanticProgress();
                }
                reasoningPart.redactedData = typedPart.redactedData;
              }
            }
            closeReasoningSegment();
            break;
          }

          case "tool-input-start": {
            closeTextSegment();
            closeReasoningSegment();
            shouldStopForCommittedLocalToolCall = false;
            const toolId = typedPart.id;
            // A restart drops the call back to `inputAvailable: false`, so an
            // earlier tracking of the same id no longer holds. Leaving it pending
            // would disable the local commit grace for the rest of the step.
            pendingProviderExecutedToolCallIds.delete(toolId);
            if (isUnavailableTool(typedPart.toolName)) {
              suppressToolCall(toolId, typedPart.toolName);
              hasActiveLocalToolInput = false;
              break;
            }
            const providerExecuted = resolveProviderExecuted(
              typedPart.toolName,
              typedPart.providerExecuted,
            );
            hasActiveLocalToolInput = providerExecuted !== true;
            noteToolProgress();
            state.toolCalls.set(toolId, {
              id: toolId,
              name: typedPart.toolName,
              arguments: "",
              inputAvailable: false,
              providerExecuted,
              dynamic: typedPart.dynamic,
              inputDeltas: [],
              inputAnnounced: false,
            });
            break;
          }

          case "tool-input-delta": {
            closeReasoningSegment();
            const toolId = typedPart.id;
            if (suppressedToolCallIds.has(toolId)) break;
            const tc = state.toolCalls.get(toolId);
            if (!tc) break;

            const previousArguments = tc.arguments;
            tc.arguments = mergeToolInputDelta(tc.arguments, typedPart.delta);
            if (tc.arguments !== previousArguments) noteToolProgress();
            tc.inputDeltas ??= [];
            pushPrivateArray(tc.inputDeltas, typedPart.delta);
            break;
          }

          case "tool-input-end": {
            closeTextSegment();
            closeReasoningSegment();
            const toolId = typedPart.id;
            if (suppressedToolCallIds.has(toolId)) {
              hasActiveLocalToolInput = false;
              break;
            }
            const tc = state.toolCalls.get(toolId);
            if (!tc) break;

            if (!tc.inputAvailable) noteToolProgress();
            tc.inputAvailable = true;
            trackProviderExecutedToolCall(toolId, tc.providerExecuted);
            hasActiveLocalToolInput = false;
            const dynamic = tc.dynamic ?? isDynamic(tc.name);
            if (dynamic) {
              tc.dynamic = true;
            }
            announceToolInputStart(tc);
            sendSSE(controller, encoder, {
              type: "tool-input-available",
              toolCallId: toolId,
              toolName: tc.name,
              input: parseToolInputObject(tc.arguments),
              ...(tc.providerExecuted !== undefined
                ? { providerExecuted: tc.providerExecuted }
                : {}),
              ...(dynamic ? { dynamic: true } : {}),
            });
            if (tc.providerExecuted !== true) {
              shouldStopForCommittedLocalToolCall = true;
            }
            break;
          }

          case "tool-input-available": {
            closeTextSegment();
            closeReasoningSegment();
            const toolId = typedPart.toolCallId ?? typedPart.id;
            if (!toolId) {
              break;
            }
            if (isUnavailableTool(typedPart.toolName)) {
              suppressToolCall(toolId, typedPart.toolName);
              hasActiveLocalToolInput = false;
              break;
            }
            const providerExecuted = resolveProviderExecuted(
              typedPart.toolName,
              typedPart.providerExecuted,
            );
            hasActiveLocalToolInput = false;
            trackProviderExecutedToolCall(toolId, providerExecuted);
            const inputStr = normalizeToolInputString(typedPart.input);
            const previous = state.toolCalls.get(toolId);
            const previousArguments = previous?.arguments ?? "";
            const resolvedArguments = mergeToolCallInput(previousArguments, inputStr);
            const wasInputAvailable = previous?.inputAvailable === true;
            if (!wasInputAvailable || resolvedArguments !== previousArguments) {
              noteToolProgress();
            }
            const dynamic = typedPart.dynamic ?? isDynamic(typedPart.toolName);
            const toolCall: StreamingToolCall = {
              id: toolId,
              name: typedPart.toolName,
              arguments: resolvedArguments,
              inputDeltas: previous?.inputDeltas ?? [],
              pendingInputStatus: previous?.pendingInputStatus,
              inputAvailable: true,
              providerExecuted,
              dynamic,
            };
            retainToolCallOccurrence(previous, toolCall);
            if (introduceToolCallOccurrence(toolCall)) {
              toolCall.inputAnnounced = previous?.inputAnnounced ?? false;
              announceToolInputStart(toolCall);
            }
            state.toolCalls.set(toolId, toolCall);

            if (!wasInputAvailable) {
              sendSSE(controller, encoder, {
                type: "tool-input-available",
                toolCallId: toolId,
                toolName: typedPart.toolName,
                input: parseToolInputObject(resolvedArguments),
                ...(providerExecuted !== undefined ? { providerExecuted } : {}),
                ...(dynamic ? { dynamic: true } : {}),
              });
            }
            if (providerExecuted !== true) {
              shouldStopForCommittedLocalToolCall = true;
            }
            break;
          }

          case "tool-call": {
            closeTextSegment();
            closeReasoningSegment();
            // tool-call fires when the full tool call is available
            const toolId = typedPart.toolCallId;
            if (isUnavailableTool(typedPart.toolName)) {
              suppressToolCall(toolId, typedPart.toolName);
              hasActiveLocalToolInput = false;
              break;
            }
            const providerExecuted = resolveProviderExecuted(
              typedPart.toolName,
              typedPart.providerExecuted,
            );
            hasActiveLocalToolInput = false;
            trackProviderExecutedToolCall(toolId, providerExecuted);
            const inputStr = normalizeToolInputString(typedPart.input);
            const previous = state.toolCalls.get(toolId);
            const previousArguments = previous?.arguments ?? "";
            const resolvedArguments = mergeToolCallInput(previousArguments, inputStr);
            const wasInputAvailable = previous?.inputAvailable === true;
            if (!wasInputAvailable || resolvedArguments !== previousArguments) {
              noteToolProgress();
            }
            const toolCall: StreamingToolCall = {
              id: toolId,
              name: typedPart.toolName,
              arguments: resolvedArguments,
              inputDeltas: previous?.inputDeltas ?? [],
              inputAnnounced: previous?.inputAnnounced ?? false,
              pendingInputStatus: previous?.pendingInputStatus,
              inputAvailable: true,
              providerExecuted,
              dynamic: typedPart.dynamic,
            };
            retainToolCallOccurrence(previous, toolCall);
            state.toolCalls.set(toolId, toolCall);

            const dynamic = typedPart.dynamic ?? isDynamic(typedPart.toolName);
            const inputObj = parseToolInputObject(typedPart.input);
            announceToolInputStart(toolCall);
            if (!wasInputAvailable) {
              sendSSE(controller, encoder, {
                type: "tool-input-available",
                toolCallId: toolId,
                toolName: typedPart.toolName,
                input: inputObj,
                ...(providerExecuted !== undefined ? { providerExecuted } : {}),
                ...(dynamic ? { dynamic: true } : {}),
              });
            }
            if (providerExecuted !== true) {
              shouldStopForCommittedLocalToolCall = true;
            }
            break;
          }

          case "tool-result": {
            closeTextSegment();
            closeReasoningSegment();
            if (
              suppressedToolCallIds.has(typedPart.toolCallId) ||
              isUnavailableTool(typedPart.toolName)
            ) {
              suppressToolCall(typedPart.toolCallId, typedPart.toolName);
              break;
            }
            const providerExecuted = resolveProviderExecuted(
              typedPart.toolName,
              typedPart.providerExecuted,
            );
            if (
              typedPart.preliminary !== true && providerExecuted === true &&
              somePrivateArray(
                state.toolResults,
                (result) =>
                  result.toolCallId === typedPart.toolCallId && result.preliminary !== true,
              )
            ) {
              break;
            }
            // A preliminary result is not terminal: the provider is still
            // working. Releasing the call here would re-arm the local commit
            // grace and truncate the stream before the final result arrives,
            // which is the failure this tracking exists to prevent.
            if (typedPart.preliminary !== true) {
              pendingProviderExecutedToolCallIds.delete(typedPart.toolCallId);
            }
            ensureToolLifecycle({
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              input: typedPart.input,
              providerExecuted,
              dynamic: typedPart.dynamic,
            });
            const dynamic = typedPart.dynamic ?? isDynamic(typedPart.toolName);
            const toolResultOutput = resolveToolResultOutput(typedPart);
            const inferredToolError = getToolResultError(toolResultOutput);
            const isExplicitError = (typedPart.isError === true ||
              isProviderToolResultError(toolResultOutput)) &&
              !isIntegrationAuthenticationActionResult(toolResultOutput);
            const isError = isExplicitError || inferredToolError !== undefined;
            const toolResultError = isExplicitError
              ? toolResultOutput
              : inferredToolError ?? toolResultOutput;
            logProviderToolPart("tool-result", {
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              providerExecuted,
              dynamic: typedPart.dynamic,
              output: toolResultOutput,
              input: typedPart.input,
              preliminary: typedPart.preliminary,
              isError,
            });
            noteToolProgress();
            // Preliminary provider output is progress, not a terminal tool
            // result. Keep the call pending without exposing a success-shaped
            // result to live clients, durable history, or continuation input.
            if (typedPart.preliminary === true) break;
            if (isError) {
              pushPrivateArray(state.toolResults, {
                toolCallId: typedPart.toolCallId,
                toolName: typedPart.toolName,
                error: toolResultError,
                ...(providerExecuted !== undefined ? { providerExecuted } : {}),
                ...(dynamic ? { dynamic: true } : {}),
              });
              sendSSE(controller, encoder, {
                type: "tool-output-error",
                toolCallId: typedPart.toolCallId,
                errorText: stringifyToolError(toolResultError),
                ...(providerExecuted !== undefined ? { providerExecuted } : {}),
                ...(dynamic ? { dynamic: true } : {}),
              });
              break;
            }

            pushPrivateArray(state.toolResults, {
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              output: toolResultOutput,
              ...(providerExecuted !== undefined ? { providerExecuted } : {}),
              ...(dynamic ? { dynamic: true } : {}),
              ...(typedPart.preliminary !== undefined
                ? { preliminary: typedPart.preliminary }
                : {}),
            });
            sendSSE(controller, encoder, {
              type: "tool-output-available",
              toolCallId: typedPart.toolCallId,
              output: toolResultOutput,
              ...(providerExecuted !== undefined ? { providerExecuted } : {}),
              ...(dynamic ? { dynamic: true } : {}),
              ...(typedPart.preliminary !== undefined
                ? { preliminary: typedPart.preliminary }
                : {}),
            });
            break;
          }

          case "tool-error": {
            closeTextSegment();
            closeReasoningSegment();
            const providerExecuted = resolveProviderExecuted(
              typedPart.toolName,
              typedPart.providerExecuted,
            );
            if (
              providerExecuted === true &&
              somePrivateArray(
                state.toolResults,
                (result) =>
                  result.toolCallId === typedPart.toolCallId && result.preliminary !== true,
              )
            ) {
              break;
            }
            pendingProviderExecutedToolCallIds.delete(typedPart.toolCallId);
            ensureToolLifecycle({
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              input: typedPart.input,
              providerExecuted,
              dynamic: typedPart.dynamic,
            });
            const dynamic = typedPart.dynamic ?? isDynamic(typedPart.toolName);
            noteToolProgress();
            logProviderToolPart("tool-error", {
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              providerExecuted,
              dynamic: typedPart.dynamic,
              error: typedPart.error,
              input: typedPart.input,
            });
            pushPrivateArray(state.toolResults, {
              toolCallId: typedPart.toolCallId,
              toolName: typedPart.toolName,
              error: typedPart.error,
              ...(providerExecuted !== undefined ? { providerExecuted } : {}),
              ...(dynamic ? { dynamic: true } : {}),
            });
            sendSSE(controller, encoder, {
              type: "tool-output-error",
              toolCallId: typedPart.toolCallId,
              errorText: stringifyToolError(typedPart.error),
              ...(providerExecuted !== undefined ? { providerExecuted } : {}),
              ...(dynamic ? { dynamic: true } : {}),
            });
            break;
          }

          case "finish": {
            sawProviderFinishPart = true;
            closeTextSegment();
            closeReasoningSegment();
            state.finishReason = typedPart.finishReason ?? null;
            state.providerMetadata = typedPart.providerMetadata;
            if (state.finishReason) {
              setActiveSpanAttributes({
                "gen_ai.response.finish_reasons": [state.finishReason],
              });
            }
            if (state.finishReason === "tool-calls") {
              commitParseablePendingToolInputs();
            }
            if (typedPart.totalUsage) {
              const input = typedPart.totalUsage.inputTokens ?? 0;
              const output = typedPart.totalUsage.outputTokens ?? 0;
              const cacheReadInputTokens = typedPart.totalUsage.cacheReadInputTokens;
              const cacheCreationInputTokens = typedPart.totalUsage.cacheCreationInputTokens;
              const cacheCreation1hInputTokens = typedPart.totalUsage.cacheCreation1hInputTokens;
              const cachedInputTokens = typedPart.totalUsage.cachedInputTokens ??
                cacheReadInputTokens;
              state.usage = {
                promptTokens: input,
                completionTokens: output,
                totalTokens: typedPart.totalUsage.totalTokens ?? input + output,
                ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
                ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
                ...(cacheCreation1hInputTokens !== undefined ? { cacheCreation1hInputTokens } : {}),
                ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
                ...(typedPart.totalUsage.reasoningTokens !== undefined
                  ? { reasoningTokens: typedPart.totalUsage.reasoningTokens }
                  : {}),
                ...(typedPart.totalUsage.billableInputTokens !== undefined
                  ? { billableInputTokens: typedPart.totalUsage.billableInputTokens }
                  : {}),
                ...(typedPart.totalUsage.billableOutputTokens !== undefined
                  ? { billableOutputTokens: typedPart.totalUsage.billableOutputTokens }
                  : {}),
                // Forward internal provider costs and deprecated charge USD fields for compatibility.
                // Customer charges use costCredits.
                ...(typedPart.totalUsage.costUsd !== undefined
                  ? { costUsd: typedPart.totalUsage.costUsd }
                  : {}),
                ...(typedPart.totalUsage.providerInputCostUsd !== undefined
                  ? { providerInputCostUsd: typedPart.totalUsage.providerInputCostUsd }
                  : {}),
                ...(typedPart.totalUsage.providerOutputCostUsd !== undefined
                  ? { providerOutputCostUsd: typedPart.totalUsage.providerOutputCostUsd }
                  : {}),
                ...(typedPart.totalUsage.providerCostUsd !== undefined
                  ? { providerCostUsd: typedPart.totalUsage.providerCostUsd }
                  : {}),
                ...(typedPart.totalUsage.veryfrontInputChargeUsd !== undefined
                  ? { veryfrontInputChargeUsd: typedPart.totalUsage.veryfrontInputChargeUsd }
                  : {}),
                ...(typedPart.totalUsage.veryfrontOutputChargeUsd !== undefined
                  ? { veryfrontOutputChargeUsd: typedPart.totalUsage.veryfrontOutputChargeUsd }
                  : {}),
                ...(typedPart.totalUsage.veryfrontChargeUsd !== undefined
                  ? { veryfrontChargeUsd: typedPart.totalUsage.veryfrontChargeUsd }
                  : {}),
                ...(typedPart.totalUsage.veryfrontBilledUsd !== undefined
                  ? { veryfrontBilledUsd: typedPart.totalUsage.veryfrontBilledUsd }
                  : {}),
                ...(typedPart.totalUsage.costCredits !== undefined
                  ? { costCredits: typedPart.totalUsage.costCredits }
                  : {}),
                ...(typedPart.totalUsage.costSource !== undefined
                  ? { costSource: typedPart.totalUsage.costSource }
                  : {}),
                ...(typedPart.totalUsage.billingMode !== undefined
                  ? { billingMode: typedPart.totalUsage.billingMode }
                  : {}),
                ...(typedPart.totalUsage.usageCaptureStatus !== undefined
                  ? { usageCaptureStatus: typedPart.totalUsage.usageCaptureStatus }
                  : {}),
              };
              callbacks?.onUsage?.(state.usage);
              setActiveSpanAttributes(buildRuntimeUsageTraceAttributes(state.usage));
            }
            break;
          }

          case "error": {
            closeTextSegment();
            closeReasoningSegment();
            if (callbacks?.streamRequiresFinish) {
              throwIfAborted(abortSignal);
              throw createRuntimeProviderStreamFailure(typedPart.error);
            }
            logger.warn("Runtime stream error:", typedPart.error);
            sendSSE(
              controller,
              encoder,
              resolveRuntimeStreamErrorEvent(typedPart.error, "provider"),
            );
            break;
          }

          default:
            // Ignore other stream parts (source, file, reasoning-*, etc.)
            break;
        }

        throwIfAborted(abortSignal);
      }

      throwIfAborted(abortSignal);

      if (callbacks?.streamLifecycleMode === "shadow") {
        let observed: StreamLifecycleShadowReport = { count: 0, categories: [] };
        try {
          observed = shadowLifecycle?.compareLegacySnapshot(state) ?? observed;
        } catch {
          shadowLifecycleFailed = true;
        }
        const categories = createPrivateSet<StreamLifecycleShadowDivergence>(
          observed.categories,
        );
        if (shadowLifecycleFailed) categories.add("shadow_error");
        const report: StreamLifecycleShadowReport = {
          count: categories.size,
          categories: [...categories].sort(compareStrings),
        };
        callbacks.onLifecycleShadowReport?.(report);
        setActiveSpanAttributes({
          "stream.lifecycle_shadow.divergence_count": report.count,
          "stream.lifecycle_shadow.divergence_categories": [...report.categories],
        });
      }
    } finally {
      finalizeUnresolvedProviderToolCalls();
      // `throwIfAborted` and `streamIterator.next()` can both throw past the
      // loop, so the upstream iterator is released here rather than only on the
      // timeout path.
      returnStreamIteratorOnce();
      reasoning?.flush();
      reasoning?.commit(state);
      delivery.flush();
      delivery.commit(state);
    }

    setActiveSpanAttributes({
      "stream.event_count": eventCount,
      "stream.tool_calls": state.toolCalls.size,
      "stream.text_length": state.accumulatedText.length,
    });
  };

  return withSpan(traceSpanName, process, traceAttributes, { kind: SpanKind.CLIENT });
}
