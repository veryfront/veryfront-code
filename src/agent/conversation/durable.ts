import {
  readEmbeddingCallDescriptor,
  selectRunEventAppendEndpoint,
} from "#veryfront/runtime/embedding-model-call-context.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { terminalRoute } from "./terminal-route.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { createInstrumentedFetch } from "#veryfront/observability/auto-instrument/http-instrumentation.ts";
import {
  isGlobalTracerProviderInstalled,
  type Span,
  trace,
} from "#veryfront/observability/tracing/api-shim.ts";
import { agUiSseEventTypes } from "../ag-ui/sse-parser.ts";
import { isVeryfrontError, NETWORK_ERROR, TIMEOUT_ERROR, VeryfrontError } from "#veryfront/errors";
import {
  FinalizedCanonicalRunSchema,
  getAppendConversationRunEventsResponseSchema,
} from "./durable-contracts.ts";
import type {
  ActiveConversationRunStatus,
  AppendConversationRunEventsResponse,
  BoundConversationAgentRunFinalizer,
  ConversationRunAppendCursorResyncResult,
  ConversationRunAppendFailureOutcome,
  ConversationRunAppendRecoveryOutcome,
  ConversationRunEventQueueController,
  ConversationRunProjection,
  ConversationRunToolCallAdmissionStart,
  CreateConversationAgentRunInput,
  FinalizeConversationAgentRunInput,
  TerminalConversationRunStatus,
} from "./durable-contracts.ts";
import {
  type AgentRunModelCallCaptureReceipt,
  getModelCallCaptureWireReceiptSchema,
} from "#veryfront/runtime/model-call-capture-receipt.ts";
import {
  type AgentRunToolCallAdmissionReceipt,
  getToolCallAdmissionWireReceiptSchema,
} from "#veryfront/runtime/tool-call-admission-receipt.ts";
import {
  type ConversationRunRuntimeObservation,
  RUNTIME_OBSERVATION_MAX_EVENTS_PER_APPEND,
  toWireRuntimeObservation,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  AppendConversationRunEventsError,
  isCursorMismatchConversationRunAppendError,
  isIgnorableConversationRunAppendError,
  isPayloadTooLargeConversationRunAppendError,
  isPermanentAuthConversationRunAppendError,
  isSupersededGenerationConversationRunAppendError,
  isTerminalRunConversationRunAppendError,
  parseAppendConversationRunEventsError,
  readAppendCursorHeaders,
} from "./durable-append-errors.ts";

export {
  AppendConversationRunEventsResponseSchema,
  CompleteConversationRunResponseSchema,
  ConversationRunProjectionSchema,
  ConversationRunStatusSchema,
  ConversationRunTargetsSchema,
  CreateConversationRunAcceptedSchema,
  getAppendConversationRunEventsResponseSchema,
  getCompleteConversationRunResponseSchema,
  getConversationRunProjectionSchema,
  getConversationRunStatusSchema,
  getConversationRunTargetsSchema,
  getCreateConversationRunAcceptedSchema,
  resolveConversationRunTargets,
} from "./durable-contracts.ts";
export {
  AppendConversationRunEventsError,
  isCursorMismatchConversationRunAppendError,
  isIgnorableConversationRunAppendError,
  isPermanentAuthConversationRunAppendError,
  parseAppendConversationRunEventsErrorBody,
} from "./durable-append-errors.ts";
import {
  normalizeConversationRunEvent,
  normalizeConversationRunEvents,
} from "./run-event-normalization.ts";
import {
  buildConversationRunEventBatches,
  MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
} from "./run-event-limits.ts";
import {
  DurableRunEventPersistenceError,
  getCanonicalPrivateConversationRunEventType,
  isPrivateConversationRunEvent,
} from "./private-run-event.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { mapPrivateArray } from "#veryfront/security/private-array.ts";
export type {
  ActiveConversationRunStatus,
  AppendConversationRunEventsResponse,
  BoundConversationAgentRunFinalizer,
  ConversationAgentRunUsage,
  ConversationRunAppendCursorResyncResult,
  ConversationRunAppendExecutionOutcome,
  ConversationRunAppendFailureOutcome,
  ConversationRunAppendRecoveryOutcome,
  ConversationRunBatchFlushOutcome,
  ConversationRunEventQueueController,
  ConversationRunProjection,
  ConversationRunQueueFlushOutcome,
  ConversationRunTargets,
  ConversationRunToolCallAdmissionStart,
  CreateConversationAgentRunInput,
  FinalizeConversationAgentRunInput,
  TerminalConversationRunStatus,
} from "./durable-contracts.ts";

const AGENT_RUN_API_TIMEOUT_MS = 15_000;
type ConversationRunApiFetch = typeof globalThis.fetch;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED_EVENT_TYPE = "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
const TOOL_CALL_START_EVENT_TYPE = "TOOL_CALL_START";
const APPEND_TRACE_EVENT_TYPES = createPrivateSet<string>(Object.values(agUiSseEventTypes));
const APPEND_TRACE_OBSERVATION_KINDS = createPrivateSet<string>([
  "execution_entry",
  "step_started",
  "step_ended",
  "step_message",
]);
const getOwnDataDescriptor = Object.getOwnPropertyDescriptor;
const IntrinsicReflectApply = Reflect.apply;
const StringPrototypeToLowerCase = String.prototype.toLowerCase;

function normalizeReceiptId(value: string): string {
  return IntrinsicReflectApply(StringPrototypeToLowerCase, value, []) as string;
}

/**
 * Wrap a trusted transport so durable run persistence stays in the active
 * execution trace. Without an installed tracer provider there is no trace to
 * join, so the transport is returned unchanged and credential-bearing requests
 * never pass through the instrumentation wrapper.
 */
export function instrumentConversationRunFetch(
  fetch: ConversationRunApiFetch,
): ConversationRunApiFetch {
  return isGlobalTracerProviderInstalled() ? createInstrumentedFetch(fetch) : fetch;
}

/**
 * Keep durable run API calls in the same distributed trace as the execution
 * span. The host deliberately does not replace globalThis.fetch, so callers
 * that do not inject a transport must opt into the framework's HTTP wrapper.
 * Explicit transports are host-owned: the trust boundary that pins them wraps
 * them with `instrumentConversationRunFetch` once, so preserving them here
 * avoids double instrumentation.
 */
function resolveConversationRunFetch(fetch?: ConversationRunApiFetch): ConversationRunApiFetch {
  return fetch ?? instrumentConversationRunFetch(globalThis.fetch);
}

function createTimedAbortSignal(timeoutMs: number, abortSignal?: AbortSignal) {
  const controller = new AbortController();
  let abortOrigin: "caller" | "timeout" | null = null;
  const timeout = setTimeout(() => {
    if (abortOrigin) return;
    abortOrigin = "timeout";
    controller.abort(new DOMException("Conversation run API request timed out", "TimeoutError"));
  }, timeoutMs);

  const onAbort = () => {
    if (abortOrigin) return;
    abortOrigin = "caller";
    controller.abort(abortSignal?.reason);
  };

  if (abortSignal?.aborted) {
    onAbort();
  } else {
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    wasAbortedByCaller: () => abortOrigin === "caller",
    cleanup: () => {
      clearTimeout(timeout);
      abortSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function backfillPurePrivateEventResponseCursor(
  responseBody: unknown,
  latestExternalEventSequence: number,
): unknown {
  if (
    !responseBody || typeof responseBody !== "object" || Array.isArray(responseBody)
  ) {
    return responseBody;
  }

  const body = responseBody as Record<string, unknown>;
  const needsBodyCursor = body.latestExternalEventSequence === undefined &&
    body.latest_external_event_sequence === undefined;
  const run = body.run;
  const runBody = run && typeof run === "object" && !Array.isArray(run)
    ? run as Record<string, unknown>
    : undefined;
  const needsRunCursor = runBody !== undefined &&
    runBody.latestExternalEventSequence === undefined &&
    runBody.latest_external_event_sequence === undefined;

  if (!needsBodyCursor && !needsRunCursor) {
    return responseBody;
  }

  const result = { ...body };
  if (needsBodyCursor) {
    const cursorKey = body.latestEventId !== undefined
      ? "latestExternalEventSequence"
      : "latest_external_event_sequence";
    result[cursorKey] = latestExternalEventSequence;
  }
  if (needsRunCursor && runBody) {
    const runResult = { ...runBody };
    const cursorKey = runBody.latestEventId !== undefined
      ? "latestExternalEventSequence"
      : "latest_external_event_sequence";
    runResult[cursorKey] = latestExternalEventSequence;
    result.run = runResult;
  }
  return result;
}

function readSubmittedModelCallCaptureIds(events: unknown[]): string[] {
  const modelCallIds: string[] = [];

  for (const event of events) {
    if (!isPrivateConversationRunEvent(event) || !event || typeof event !== "object") {
      continue;
    }
    const record = event as Record<string, unknown>;
    if (record.type !== AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED_EVENT_TYPE) {
      continue;
    }
    if (typeof record.modelCallId === "string" && UUID_PATTERN.test(record.modelCallId)) {
      modelCallIds.push(record.modelCallId);
    }
  }

  return modelCallIds;
}

function requireUniqueSubmittedModelCallCaptureIds(modelCallIds: string[]): void {
  const seen = createPrivateSet<string>();
  for (const modelCallId of modelCallIds) {
    const key = normalizeReceiptId(modelCallId);
    if (seen.has(key)) {
      throw new DurableRunEventPersistenceError(
        "Duplicate model call capture identity in run event append",
      );
    }
    seen.add(key);
  }
}

function validateAppendModelCallCaptureReceipts(input: {
  response: AppendConversationRunEventsResponse;
  submittedModelCallIds: string[];
  canonicalRunId: string;
}): void {
  const expectedIds = createPrivateSet<string>();
  for (const id of input.submittedModelCallIds) {
    expectedIds.add(normalizeReceiptId(id));
  }
  const receipts = input.response.modelCallCaptures ?? [];

  if (expectedIds.size === 0) {
    if (receipts.length > 0) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned model call captures for an append without submitted captures",
      );
    }
    return;
  }

  if (input.response.modelCallCaptures === undefined) {
    throw new DurableRunEventPersistenceError(
      "Append receipt is missing model call capture acknowledgements",
    );
  }

  if (receipts.length !== expectedIds.size) {
    throw new DurableRunEventPersistenceError(
      "Append receipt model call capture acknowledgement count does not match the submitted captures",
    );
  }

  validateModelCallCaptureReceiptIdentities(input, receipts, expectedIds);
}

function validateModelCallCaptureReceiptIdentities(
  input: Parameters<typeof validateAppendModelCallCaptureReceipts>[0],
  receipts: NonNullable<AppendConversationRunEventsResponse["modelCallCaptures"]>,
  expectedIds: ReturnType<typeof createPrivateSet<string>>,
): void {
  const receivedIds = createPrivateSet<string>();
  const receivedEventIds = createPrivateSet<string>();
  const canonicalRunId = normalizeReceiptId(input.canonicalRunId);
  for (const receipt of receipts) {
    const modelCallId = normalizeReceiptId(receipt.modelCallId);
    if (receivedEventIds.has(receipt.eventId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned duplicate model call capture event identifiers",
      );
    }
    receivedEventIds.add(receipt.eventId);
    if (normalizeReceiptId(receipt.runId) !== canonicalRunId) {
      throw new DurableRunEventPersistenceError(
        "Append receipt model call capture identifies a different canonical run",
      );
    }
    if (!expectedIds.has(modelCallId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt model call capture does not match a submitted capture",
      );
    }
    if (receivedIds.has(modelCallId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned duplicate model call capture acknowledgements",
      );
    }
    receivedIds.add(modelCallId);
  }

  for (const modelCallId of expectedIds) {
    if (!receivedIds.has(modelCallId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt is missing a submitted model call capture acknowledgement",
      );
    }
  }
}

interface SubmittedToolCallAdmissionStart {
  occurrenceId: string;
  eventIndex: number;
  toolCallId: string;
}

function isToolCallStartEvent(value: unknown): value is { toolCallId: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record.type === TOOL_CALL_START_EVENT_TYPE &&
    typeof record.toolCallId === "string" &&
    record.toolCallId.length > 0;
}

function readSubmittedToolCallAdmissionStarts(input: {
  events: unknown[];
  toolCallStarts?: ConversationRunToolCallAdmissionStart[];
}): SubmittedToolCallAdmissionStart[] {
  if (!input.toolCallStarts || input.toolCallStarts.length === 0) {
    return [];
  }

  const seenOccurrences = createPrivateSet<string>();
  const seenEventIndexes = createPrivateSet<number>();
  const submitted: SubmittedToolCallAdmissionStart[] = [];

  for (const start of input.toolCallStarts) {
    if (!UUID_PATTERN.test(start.occurrenceId)) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar occurrence_id must be a UUID",
      );
    }
    if (!Number.isInteger(start.eventIndex) || start.eventIndex < 0) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar event_index must select an event in the append",
      );
    }
    if (seenEventIndexes.has(start.eventIndex)) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar references the same event more than once",
      );
    }
    seenEventIndexes.add(start.eventIndex);

    const event = input.events[start.eventIndex];
    if (!isToolCallStartEvent(event)) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar event_index must select a TOOL_CALL_START event",
      );
    }

    const occurrenceId = normalizeReceiptId(start.occurrenceId);
    if (seenOccurrences.has(occurrenceId)) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar contains duplicate occurrence_id values",
      );
    }
    seenOccurrences.add(occurrenceId);
    submitted.push({
      occurrenceId,
      eventIndex: start.eventIndex,
      toolCallId: event.toolCallId,
    });
  }

  return submitted;
}

function toWireToolCallAdmissionStarts(
  starts: SubmittedToolCallAdmissionStart[],
): Array<{ occurrence_id: string; event_index: number }> {
  return starts.map((start) => ({
    occurrence_id: start.occurrenceId,
    event_index: start.eventIndex,
  }));
}

function readSubmittedRuntimeObservations(input: {
  events: unknown[];
  runtimeObservations?: ConversationRunRuntimeObservation[];
}): ConversationRunRuntimeObservation[] {
  if (!input.runtimeObservations || input.runtimeObservations.length === 0) {
    return [];
  }
  const seenEventIndexes = createPrivateSet<number>();
  const submitted: ConversationRunRuntimeObservation[] = [];
  for (const item of input.runtimeObservations) {
    if (!Number.isInteger(item.eventIndex) || item.eventIndex < 0) {
      throw new DurableRunEventPersistenceError(
        "Runtime observation sidecar event_index must select an event in the append",
      );
    }
    if (item.eventIndex >= input.events.length) {
      throw new DurableRunEventPersistenceError(
        "Runtime observation sidecar event_index must select an event in the append",
      );
    }
    if (seenEventIndexes.has(item.eventIndex)) {
      throw new DurableRunEventPersistenceError(
        "Runtime observation sidecar references the same event more than once",
      );
    }
    seenEventIndexes.add(item.eventIndex);
    submitted.push({
      observation: item.observation,
      eventIndex: item.eventIndex,
    });
  }
  return submitted;
}

function toWireRuntimeObservations(
  observations: ConversationRunRuntimeObservation[],
): { version: 1; observations: ReturnType<typeof toWireRuntimeObservation>[] } | undefined {
  if (observations.length === 0) return undefined;
  if (observations.length > RUNTIME_OBSERVATION_MAX_EVENTS_PER_APPEND) {
    throw new DurableRunEventPersistenceError(
      "Runtime observation sidecar supports at most 100 observations",
    );
  }
  return {
    version: 1,
    observations: observations.map((observation) => toWireRuntimeObservation(observation)),
  };
}

function validateAppendToolCallAdmissionReceipts(input: {
  response: AppendConversationRunEventsResponse;
  submittedStarts: SubmittedToolCallAdmissionStart[];
  canonicalRunId: string;
}): void {
  const expectedByOccurrence = new Map<string, SubmittedToolCallAdmissionStart>();
  for (const start of input.submittedStarts) {
    expectedByOccurrence.set(start.occurrenceId, start);
  }

  const receipts = input.response.toolCallAdmissions ?? [];
  if (expectedByOccurrence.size === 0) {
    if (receipts.length > 0) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned tool call admissions for an append without submitted starts",
      );
    }
    return;
  }

  if (input.response.toolCallAdmissions === undefined) {
    throw new DurableRunEventPersistenceError(
      "Append receipt is missing tool call admission acknowledgements",
    );
  }

  if (receipts.length !== expectedByOccurrence.size) {
    throw new DurableRunEventPersistenceError(
      "Append receipt tool call admission acknowledgement count does not match the submitted starts",
    );
  }

  validateToolCallAdmissionReceiptIdentities(input, receipts, expectedByOccurrence);
}

function validateToolCallAdmissionReceiptIdentities(
  input: Parameters<typeof validateAppendToolCallAdmissionReceipts>[0],
  receipts: NonNullable<AppendConversationRunEventsResponse["toolCallAdmissions"]>,
  expectedByOccurrence: Map<string, SubmittedToolCallAdmissionStart>,
): void {
  const seenOccurrences = createPrivateSet<string>();
  const seenDurableEventIds = createPrivateSet<string>();
  const canonicalRunId = normalizeReceiptId(input.canonicalRunId);

  for (const receipt of receipts) {
    const occurrenceId = normalizeReceiptId(receipt.occurrenceId);
    const submitted = expectedByOccurrence.get(occurrenceId);
    if (!submitted) {
      throw new DurableRunEventPersistenceError(
        "Append receipt tool call admission does not match a submitted occurrence",
      );
    }
    if (seenOccurrences.has(occurrenceId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned duplicate tool call admission occurrences",
      );
    }
    seenOccurrences.add(occurrenceId);

    if (normalizeReceiptId(receipt.runId) !== canonicalRunId) {
      throw new DurableRunEventPersistenceError(
        "Append receipt tool call admission identifies a different canonical run",
      );
    }
    if (receipt.toolCallId !== submitted.toolCallId) {
      throw new DurableRunEventPersistenceError(
        "Append receipt tool call admission does not match the submitted tool call",
      );
    }
    if (receipt.admissionEventId === receipt.startEventId) {
      throw new DurableRunEventPersistenceError(
        "Append receipt tool call admission reuses one durable event identifier",
      );
    }
    if (seenDurableEventIds.has(receipt.admissionEventId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned duplicate tool call durable event identifiers",
      );
    }
    seenDurableEventIds.add(receipt.admissionEventId);
    if (seenDurableEventIds.has(receipt.startEventId)) {
      throw new DurableRunEventPersistenceError(
        "Append receipt returned duplicate tool call durable event identifiers",
      );
    }
    seenDurableEventIds.add(receipt.startEventId);
  }
}

function shiftToolCallAdmissionStarts(
  starts: ConversationRunToolCallAdmissionStart[] | undefined,
  offset: number,
): ConversationRunToolCallAdmissionStart[] {
  if (!starts || starts.length === 0) {
    return [];
  }
  return starts.map((start) => ({
    occurrenceId: start.occurrenceId,
    eventIndex: start.eventIndex + offset,
  }));
}

function shiftRuntimeObservations(
  observations: ConversationRunRuntimeObservation[] | undefined,
  offset: number,
): ConversationRunRuntimeObservation[] {
  if (!observations || observations.length === 0) {
    return [];
  }
  return observations.map((observation) => ({
    observation: observation.observation,
    eventIndex: observation.eventIndex + offset,
  }));
}

function selectToolCallAdmissionStartsForRange(input: {
  starts?: ConversationRunToolCallAdmissionStart[];
  startIndex: number;
  eventCount: number;
}): ConversationRunToolCallAdmissionStart[] {
  if (!input.starts || input.starts.length === 0) {
    return [];
  }
  const endIndex = input.startIndex + input.eventCount;
  return input.starts
    .filter((start) => start.eventIndex >= input.startIndex && start.eventIndex < endIndex)
    .map((start) => ({
      occurrenceId: start.occurrenceId,
      eventIndex: start.eventIndex - input.startIndex,
    }));
}

function selectRuntimeObservationsForRange(input: {
  observations?: ConversationRunRuntimeObservation[];
  startIndex: number;
  eventCount: number;
}): ConversationRunRuntimeObservation[] {
  if (!input.observations || input.observations.length === 0) {
    return [];
  }
  const endIndex = input.startIndex + input.eventCount;
  return input.observations
    .filter((observation) =>
      observation.eventIndex >= input.startIndex && observation.eventIndex < endIndex
    )
    .map((observation) => ({
      observation: observation.observation,
      eventIndex: observation.eventIndex - input.startIndex,
    }));
}

function normalizeAppendEvents(input: {
  events: unknown[];
  hasPrivateSidecars: boolean;
}): unknown[] {
  if (!input.hasPrivateSidecars) {
    return normalizeConversationRunEvents(
      input.events as Parameters<typeof normalizeConversationRunEvents>[0],
    );
  }

  const normalizedEvents: unknown[] = [];
  for (const event of input.events) {
    const normalized = normalizeConversationRunEvent(
      event as Parameters<typeof normalizeConversationRunEvent>[0],
    );
    if (normalized.length !== 1) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar requires stable event indexes after normalization",
      );
    }
    normalizedEvents.push(normalized[0]);
  }
  return normalizedEvents;
}

/** Error shape for conversation run terminal state. */
export class ConversationRunTerminalStateError extends Error {
  readonly status: TerminalConversationRunStatus;
  readonly run: Pick<ConversationRunProjection, "runId" | "status">;

  constructor(
    run: Pick<ConversationRunProjection, "runId" | "status">,
    status: TerminalConversationRunStatus,
  ) {
    super(`Conversation run ${run.runId} became ${status} before host execution finished`);
    this.name = "ConversationRunTerminalStateError";
    this.status = status;
    this.run = run;
  }
}

/** Check whether a conversation run status is active. */
export function isActiveConversationRunStatus(
  status: ConversationRunProjection["status"],
): status is ActiveConversationRunStatus {
  return status === "pending" || status === "running" || status === "waiting_for_tool";
}

/** Check whether a conversation run projection can accept more events. */
export function isAppendableConversationRunProjection(run: ConversationRunProjection): boolean {
  return (
    run.status !== "completed" &&
    run.status !== "failed" &&
    run.status !== "cancelled" &&
    run.status !== "waiting_for_tool" &&
    run.waitingToolCallId === null &&
    run.waitingToolName === null
  );
}

/**
 * The run reached a terminal status server-side. Both this and a `waiting_for_tool`
 * projection are non-appendable, but only this one means the run can never be
 * completed either, so the two must not share a stop reason.
 */
export function isTerminalConversationRunProjection(run: ConversationRunProjection): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "cancelled"
  );
}

/** @deprecated Use authenticated append receipts and cursor mismatch headers. */
export async function resyncConversationRunAppendCursor(input: {
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  previousLatestExternalEventSequence: number;
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<{
  result: ConversationRunAppendCursorResyncResult;
  run: ConversationRunProjection;
}> {
  const run = await getConversationRun({
    authToken: input.authToken,
    apiUrl: input.apiUrl,
    conversationId: input.conversationId,
    runId: input.runId,
    abortSignal: input.abortSignal,
    fetch: input.fetch,
  });

  if (!isAppendableConversationRunProjection(run)) {
    return {
      result: "non_appendable",
      run,
    };
  }

  if (run.latestExternalEventSequence > input.previousLatestExternalEventSequence) {
    return {
      result: "advanced",
      run,
    };
  }

  return {
    result: "unchanged",
    run,
  };
}

/** Recover conversation run cursor mismatch helper. */
export async function recoverConversationRunCursorMismatch(input: {
  error: unknown;
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  cursorResyncsThisFlush: number;
  maxCursorResyncsPerFlush: number;
  cursorMode?: "external_sequence" | "durable_event_id";
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<{
  outcome: ConversationRunAppendRecoveryOutcome;
  latestEventId: number;
  latestExternalEventSequence: number;
  disableReason?:
    | "cursor_resyncs_exhausted"
    | "cursor_mismatch_ambiguous"
    | "non_appendable"
    | "run_terminal";
  run?: ConversationRunProjection;
}> {
  if (!isCursorMismatchConversationRunAppendError(input.error)) {
    return {
      outcome: "bubbled",
      latestEventId: input.latestEventId,
      latestExternalEventSequence: input.latestExternalEventSequence,
    };
  }

  // Durable-ID batches are replayed only when the append endpoint itself proves
  // exact replay or a committed prefix and returns 200. A cursor mismatch is
  // therefore ambiguous and must never resync to the latest projection, which
  // could duplicate a partially committed context after unrelated events.
  if (input.cursorMode === "durable_event_id") {
    return {
      outcome: "stopped",
      latestEventId: input.latestEventId,
      latestExternalEventSequence: input.latestExternalEventSequence,
      disableReason: "cursor_mismatch_ambiguous",
    };
  }

  if (input.cursorResyncsThisFlush >= input.maxCursorResyncsPerFlush) {
    return {
      outcome: "stopped",
      latestEventId: input.latestEventId,
      latestExternalEventSequence: input.latestExternalEventSequence,
      disableReason: "cursor_resyncs_exhausted",
    };
  }

  const cursor = input.error.cursor;
  if (
    cursor && cursor.latestEventId >= input.latestEventId &&
    cursor.latestExternalEventSequence > input.latestExternalEventSequence
  ) {
    return { outcome: "resumed", ...cursor };
  }
  // A missing or stale hint is not permission to read through an append-only token,
  // nor evidence that an ambiguous batch can be safely replayed.
  return {
    outcome: "stopped",
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
    disableReason: "cursor_mismatch_ambiguous",
  };
}

type ConversationRunAppendDisableReason =
  | "cursor_resyncs_exhausted"
  | "cursor_mismatch_ambiguous"
  | "non_appendable"
  | "ignorable_append_rejection"
  | "run_terminal"
  | "payload_too_large"
  | "auth_rejected"
  | "superseded_generation"
  | "invalid_acknowledgement"
  | "invalid_event_batch";

/** A known local route-contract violation occurred before any append HTTP request. */
class InvalidConversationRunEventBatchError extends Error {
  constructor(cause: unknown) {
    super("Run event batch violates its append endpoint contract", { cause });
    this.name = "InvalidConversationRunEventBatchError";
  }
}

/** Accepted transport bytes cannot safely be retried after their acknowledgement fails validation. */
class InvalidConversationRunAppendAcknowledgementError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Accepted append acknowledgement is invalid", {
      cause,
    });
    this.name = "InvalidConversationRunAppendAcknowledgementError";
  }
}

function stoppedAppendFailureReason(
  input: { error: unknown },
): ConversationRunAppendDisableReason | undefined {
  if (input.error instanceof InvalidConversationRunEventBatchError) return "invalid_event_batch";
  if (input.error instanceof InvalidConversationRunAppendAcknowledgementError) {
    return "invalid_acknowledgement";
  }
  // Terminal runs cannot be finalized, whereas other
  // ignorable rejections retain the generic stop reason.
  if (isTerminalRunConversationRunAppendError(input.error)) return "run_terminal";
  if (isIgnorableConversationRunAppendError(input.error)) return "ignorable_append_rejection";
  // A fenced generation is a hand-off, so it must be checked before the generic 401/403.
  if (isSupersededGenerationConversationRunAppendError(input.error)) {
    return "superseded_generation";
  }
  if (isPermanentAuthConversationRunAppendError(input.error)) return "auth_rejected";
  // The same oversized bytes fail every retry, so stop instead of retrying.
  if (isPayloadTooLargeConversationRunAppendError(input.error)) return "payload_too_large";
  return undefined;
}

/** Recover conversation run append failure helper. */
export async function recoverConversationRunAppendFailure(input: {
  error: unknown;
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  cursorResyncsThisFlush: number;
  maxCursorResyncsPerFlush: number;
  cursorMode?: "external_sequence" | "durable_event_id";
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<{
  outcome: ConversationRunAppendFailureOutcome;
  latestEventId: number;
  latestExternalEventSequence: number;
  disableReason?: ConversationRunAppendDisableReason;
  errorMessage?: string;
  retryCause?: "timeout";
  run?: ConversationRunProjection;
}> {
  const cursorRecovery = await recoverConversationRunCursorMismatch({
    error: input.error,
    authToken: input.authToken,
    apiUrl: input.apiUrl,
    conversationId: input.conversationId,
    runId: input.runId,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
    cursorResyncsThisFlush: input.cursorResyncsThisFlush,
    maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush,
    cursorMode: input.cursorMode,
    abortSignal: input.abortSignal,
    fetch: input.fetch,
  });

  if (cursorRecovery.outcome === "resumed") {
    return {
      outcome: "resumed",
      latestEventId: cursorRecovery.latestEventId,
      latestExternalEventSequence: cursorRecovery.latestExternalEventSequence,
      ...(cursorRecovery.run ? { run: cursorRecovery.run } : {}),
    };
  }

  if (cursorRecovery.outcome === "stopped") {
    return {
      outcome: "stopped",
      latestEventId: cursorRecovery.latestEventId,
      latestExternalEventSequence: cursorRecovery.latestExternalEventSequence,
      disableReason: cursorRecovery.disableReason,
      ...(cursorRecovery.run ? { run: cursorRecovery.run } : {}),
    };
  }

  const disableReason = stoppedAppendFailureReason(input);
  if (disableReason) {
    return {
      outcome: "stopped",
      latestEventId: cursorRecovery.latestEventId,
      latestExternalEventSequence: cursorRecovery.latestExternalEventSequence,
      disableReason,
      ...(cursorRecovery.run ? { run: cursorRecovery.run } : {}),
    };
  }

  return {
    outcome: "retry_scheduled",
    latestEventId: cursorRecovery.latestEventId,
    latestExternalEventSequence: cursorRecovery.latestExternalEventSequence,
    errorMessage: input.error instanceof Error ? input.error.message : String(input.error),
    ...(isVeryfrontError(input.error) && input.error.slug === "timeout-error"
      ? { retryCause: "timeout" as const }
      : {}),
    ...(cursorRecovery.run ? { run: cursorRecovery.run } : {}),
  };
}

/** Recover conversation run append execution helper. */
export async function recoverConversationRunAppendExecution(input: {
  error: unknown;
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  remainingEvents: unknown[];
  pendingEvents: unknown[];
  remainingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
  pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
  remainingRuntimeObservations?: ConversationRunRuntimeObservation[];
  pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
  cursorResyncsThisFlush: number;
  consecutiveFailures: number;
  maxCursorResyncsPerFlush: number;
  cursorMode?: "external_sequence" | "durable_event_id";
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<
  | {
    outcome: "resumed";
    latestEventId: number;
    latestExternalEventSequence: number;
    pendingEvents: unknown[];
    pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
    pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
    consecutiveFailures: number;
  }
  | {
    outcome: "stopped";
    latestEventId: number;
    latestExternalEventSequence: number;
    disableReason?: ConversationRunAppendDisableReason;
  }
  | {
    outcome: "retry_scheduled";
    latestEventId: number;
    latestExternalEventSequence: number;
    pendingEvents: unknown[];
    pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
    pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
    consecutiveFailures: number;
    errorMessage: string;
    retryCause?: "timeout";
  }
> {
  const recovered = await recoverConversationRunAppendFailure({
    error: input.error,
    authToken: input.authToken,
    apiUrl: input.apiUrl,
    conversationId: input.conversationId,
    runId: input.runId,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
    cursorResyncsThisFlush: input.cursorResyncsThisFlush,
    maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush,
    cursorMode: input.cursorMode,
    abortSignal: input.abortSignal,
    fetch: input.fetch,
  });

  const pendingToolCallStarts = [
    ...(input.remainingToolCallStarts ?? []),
    ...shiftToolCallAdmissionStarts(input.pendingToolCallStarts, input.remainingEvents.length),
  ];
  const pendingRuntimeObservations = [
    ...(input.remainingRuntimeObservations ?? []),
    ...shiftRuntimeObservations(input.pendingRuntimeObservations, input.remainingEvents.length),
  ];

  if (recovered.outcome === "resumed") {
    return {
      outcome: "resumed",
      latestEventId: recovered.latestEventId,
      latestExternalEventSequence: recovered.latestExternalEventSequence,
      pendingEvents: [...input.remainingEvents, ...input.pendingEvents],
      ...(pendingToolCallStarts.length > 0 ? { pendingToolCallStarts } : {}),
      ...(pendingRuntimeObservations.length > 0 ? { pendingRuntimeObservations } : {}),
      consecutiveFailures: 0,
    };
  }

  if (recovered.outcome === "stopped") {
    return {
      outcome: "stopped",
      latestEventId: recovered.latestEventId,
      latestExternalEventSequence: recovered.latestExternalEventSequence,
      ...(recovered.disableReason ? { disableReason: recovered.disableReason } : {}),
    };
  }

  return {
    outcome: "retry_scheduled",
    latestEventId: recovered.latestEventId,
    latestExternalEventSequence: recovered.latestExternalEventSequence,
    pendingEvents: [...input.remainingEvents, ...input.pendingEvents],
    ...(pendingToolCallStarts.length > 0 ? { pendingToolCallStarts } : {}),
    ...(pendingRuntimeObservations.length > 0 ? { pendingRuntimeObservations } : {}),
    consecutiveFailures: input.consecutiveFailures + 1,
    errorMessage: recovered.errorMessage ?? "Conversation run append failed",
    ...(recovered.retryCause ? { retryCause: recovered.retryCause } : {}),
  };
}

function notifyConversationRunAppendAcknowledged(
  input: Parameters<typeof flushConversationRunEventBatches>[0],
  response: AppendConversationRunEventsResponse,
): void {
  if (response.modelCallCaptures && response.modelCallCaptures.length > 0) {
    input.onModelCallCaptureReceipts?.(response.modelCallCaptures);
  }
  if (response.toolCallAdmissions && response.toolCallAdmissions.length > 0) {
    input.onToolCallAdmissionReceipts?.(response.toolCallAdmissions);
  }
  input.onAppendAcknowledged?.(response);
}

function formatConversationRunBatchRecovery(
  recovered: Awaited<ReturnType<typeof recoverConversationRunAppendExecution>>,
): Exclude<Awaited<ReturnType<typeof flushConversationRunEventBatches>>, { outcome: "flushed" }> {
  if (recovered.outcome === "stopped") {
    return {
      outcome: "stopped",
      latestEventId: recovered.latestEventId,
      latestExternalEventSequence: recovered.latestExternalEventSequence,
      ...(recovered.disableReason ? { disableReason: recovered.disableReason } : {}),
    };
  }

  return {
    outcome: recovered.outcome,
    latestEventId: recovered.latestEventId,
    latestExternalEventSequence: recovered.latestExternalEventSequence,
    pendingEvents: recovered.pendingEvents,
    ...(recovered.pendingToolCallStarts && recovered.pendingToolCallStarts.length > 0
      ? { pendingToolCallStarts: recovered.pendingToolCallStarts }
      : {}),
    ...(recovered.pendingRuntimeObservations && recovered.pendingRuntimeObservations.length > 0
      ? { pendingRuntimeObservations: recovered.pendingRuntimeObservations }
      : {}),
    consecutiveFailures: recovered.consecutiveFailures,
    ...(recovered.outcome === "retry_scheduled"
      ? {
        errorMessage: recovered.errorMessage,
        ...(recovered.retryCause ? { retryCause: recovered.retryCause } : {}),
      }
      : {}),
  };
}

/** Flush conversation run event batches. */
export async function flushConversationRunEventBatches(input: {
  authToken: string;
  /** Resolve the current exact-run writer credential before each append request. */
  getAuthToken?: () => string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  events: unknown[];
  toolCallStarts?: ConversationRunToolCallAdmissionStart[];
  runtimeObservations?: ConversationRunRuntimeObservation[];
  pendingEvents?: unknown[];
  pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
  pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
  maxEventsPerBatch: number;
  maxBatchPayloadBytes?: number;
  cursorResyncsThisFlush?: number;
  consecutiveFailures?: number;
  maxCursorResyncsPerFlush: number;
  abortSignal?: AbortSignal;
  onAppendRequest?: () => void;
  onModelCallCaptureReceipts?: (receipts: AgentRunModelCallCaptureReceipt[]) => void;
  onToolCallAdmissionReceipts?: (receipts: AgentRunToolCallAdmissionReceipt[]) => void;
  /** Original accepted/replayed row identities; never inferred from the latest cursor. */
  onAppendAcknowledged?: (receipt: AppendConversationRunEventsResponse) => void;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<
  | {
    outcome: "flushed";
    latestEventId: number;
    latestExternalEventSequence: number;
  }
  | {
    outcome: "resumed" | "retry_scheduled";
    latestEventId: number;
    latestExternalEventSequence: number;
    pendingEvents: unknown[];
    pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
    pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
    consecutiveFailures: number;
    errorMessage?: string;
    retryCause?: "timeout";
  }
  | {
    outcome: "stopped";
    latestEventId: number;
    latestExternalEventSequence: number;
    disableReason?: ConversationRunAppendDisableReason;
  }
> {
  const batches = buildConversationRunEventBatches({
    events: input.events,
    maxEventsPerBatch: input.runtimeObservations?.length
      ? Math.min(input.maxEventsPerBatch, RUNTIME_OBSERVATION_MAX_EVENTS_PER_APPEND)
      : input.maxEventsPerBatch,
    maxBatchPayloadBytes: input.maxBatchPayloadBytes,
  });

  let latestEventId = input.latestEventId;
  let latestExternalEventSequence = input.latestExternalEventSequence;
  let batchStartIndex = 0;

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    input.abortSignal?.throwIfAborted();
    const batch = batches[batchIndex];
    if (!batch) {
      continue;
    }
    const cursorMode = batch.some(isPrivateConversationRunEvent)
      ? "durable_event_id" as const
      : "external_sequence" as const;
    const batchToolCallStarts = selectToolCallAdmissionStartsForRange({
      starts: input.toolCallStarts,
      startIndex: batchStartIndex,
      eventCount: batch.length,
    });
    const batchRuntimeObservations = selectRuntimeObservationsForRange({
      observations: input.runtimeObservations,
      startIndex: batchStartIndex,
      eventCount: batch.length,
    });
    try {
      input.onAppendRequest?.();
      const response = await appendConversationRunEvents({
        authToken: input.getAuthToken?.() ?? input.authToken,
        apiUrl: input.apiUrl,
        conversationId: input.conversationId,
        runId: input.runId,
        canonicalRunId: input.canonicalRunId,
        ...(cursorMode === "durable_event_id" ? { expectedPreviousEventId: latestEventId } : {}),
        expectedPreviousExternalEventSequence: latestExternalEventSequence,
        events: batch,
        toolCallStarts: batchToolCallStarts,
        runtimeObservations: batchRuntimeObservations,
        abortSignal: input.abortSignal,
        fetch: input.fetch,
      });
      notifyConversationRunAppendAcknowledged(input, response);
      latestEventId = response.latestEventId;
      latestExternalEventSequence = response.latestExternalEventSequence;
      batchStartIndex += batch.length;
    } catch (error) {
      input.abortSignal?.throwIfAborted();
      const remainingEvents = batches.slice(batchIndex).flat();
      const remainingToolCallStarts = selectToolCallAdmissionStartsForRange({
        starts: input.toolCallStarts,
        startIndex: batchStartIndex,
        eventCount: remainingEvents.length,
      });
      const remainingRuntimeObservations = selectRuntimeObservationsForRange({
        observations: input.runtimeObservations,
        startIndex: batchStartIndex,
        eventCount: remainingEvents.length,
      });
      const recovered = await recoverConversationRunAppendExecution({
        error,
        authToken: input.authToken,
        apiUrl: input.apiUrl,
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId,
        latestExternalEventSequence,
        remainingEvents,
        pendingEvents: input.pendingEvents ?? [],
        remainingToolCallStarts,
        pendingToolCallStarts: input.pendingToolCallStarts,
        remainingRuntimeObservations,
        pendingRuntimeObservations: input.pendingRuntimeObservations,
        cursorResyncsThisFlush: input.cursorResyncsThisFlush ?? 0,
        consecutiveFailures: input.consecutiveFailures ?? 0,
        maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush,
        cursorMode,
        abortSignal: input.abortSignal,
        fetch: input.fetch,
      });

      return formatConversationRunBatchRecovery(recovered);
    }
  }

  return {
    outcome: "flushed",
    latestEventId,
    latestExternalEventSequence,
  };
}

function formatConversationRunQueueFailure(
  flushed: Exclude<
    Awaited<ReturnType<typeof flushConversationRunEventBatches>>,
    { outcome: "flushed" }
  >,
): Exclude<Awaited<ReturnType<typeof flushConversationRunEventQueue>>, { outcome: "flushed" }> {
  if (flushed.outcome === "stopped") {
    return {
      outcome: "stopped",
      latestEventId: flushed.latestEventId,
      latestExternalEventSequence: flushed.latestExternalEventSequence,
      ...(flushed.disableReason ? { disableReason: flushed.disableReason } : {}),
    };
  }

  return {
    outcome: "retry_scheduled",
    latestEventId: flushed.latestEventId,
    latestExternalEventSequence: flushed.latestExternalEventSequence,
    pendingEvents: flushed.pendingEvents,
    ...(flushed.pendingToolCallStarts && flushed.pendingToolCallStarts.length > 0
      ? { pendingToolCallStarts: flushed.pendingToolCallStarts }
      : {}),
    ...(flushed.pendingRuntimeObservations && flushed.pendingRuntimeObservations.length > 0
      ? { pendingRuntimeObservations: flushed.pendingRuntimeObservations }
      : {}),
    consecutiveFailures: flushed.consecutiveFailures,
    errorMessage: flushed.errorMessage ?? "Conversation run append failed",
    ...(flushed.retryCause ? { retryCause: flushed.retryCause } : {}),
  };
}

/** Flush conversation run event queue. */
export async function flushConversationRunEventQueue(input: {
  authToken: string;
  /** Resolve the current exact-run writer credential before each append request. */
  getAuthToken?: () => string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  events: unknown[];
  toolCallStarts?: ConversationRunToolCallAdmissionStart[];
  runtimeObservations?: ConversationRunRuntimeObservation[];
  maxEventsPerBatch: number;
  maxBatchPayloadBytes?: number;
  maxCursorResyncsPerFlush: number;
  consecutiveFailures?: number;
  abortSignal?: AbortSignal;
  onAppendRequest?: () => void;
  onModelCallCaptureReceipts?: (receipts: AgentRunModelCallCaptureReceipt[]) => void;
  onToolCallAdmissionReceipts?: (receipts: AgentRunToolCallAdmissionReceipt[]) => void;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<
  | {
    outcome: "flushed";
    latestEventId: number;
    latestExternalEventSequence: number;
  }
  | {
    outcome: "stopped";
    latestEventId: number;
    latestExternalEventSequence: number;
    disableReason?: ConversationRunAppendDisableReason;
  }
  | {
    outcome: "retry_scheduled";
    latestEventId: number;
    latestExternalEventSequence: number;
    pendingEvents: unknown[];
    pendingToolCallStarts?: ConversationRunToolCallAdmissionStart[];
    pendingRuntimeObservations?: ConversationRunRuntimeObservation[];
    consecutiveFailures: number;
    errorMessage: string;
    retryCause?: "timeout";
  }
> {
  let latestEventId = input.latestEventId;
  let latestExternalEventSequence = input.latestExternalEventSequence;
  let pendingEvents = [...input.events];
  let pendingToolCallStarts = input.toolCallStarts ?? [];
  let pendingRuntimeObservations = input.runtimeObservations ?? [];
  let cursorResyncsThisFlush = 0;
  let consecutiveFailures = input.consecutiveFailures ?? 0;

  while (pendingEvents.length > 0) {
    const events = pendingEvents;
    const toolCallStarts = pendingToolCallStarts;
    const runtimeObservations = pendingRuntimeObservations;
    pendingEvents = [];
    pendingToolCallStarts = [];
    pendingRuntimeObservations = [];

    const flushed = await flushConversationRunEventBatches({
      authToken: input.authToken,
      getAuthToken: input.getAuthToken,
      apiUrl: input.apiUrl,
      conversationId: input.conversationId,
      runId: input.runId,
      canonicalRunId: input.canonicalRunId,
      latestEventId,
      latestExternalEventSequence,
      events,
      toolCallStarts,
      runtimeObservations,
      pendingEvents,
      pendingToolCallStarts,
      pendingRuntimeObservations,
      maxEventsPerBatch: input.maxEventsPerBatch,
      maxBatchPayloadBytes: input.maxBatchPayloadBytes,
      cursorResyncsThisFlush,
      consecutiveFailures,
      maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush,
      abortSignal: input.abortSignal,
      onAppendRequest: input.onAppendRequest,
      onModelCallCaptureReceipts: input.onModelCallCaptureReceipts,
      onToolCallAdmissionReceipts: input.onToolCallAdmissionReceipts,
      fetch: input.fetch,
    });

    latestEventId = flushed.latestEventId;
    latestExternalEventSequence = flushed.latestExternalEventSequence;

    if (flushed.outcome === "flushed") {
      consecutiveFailures = 0;
      continue;
    }

    if (flushed.outcome === "resumed") {
      pendingEvents = flushed.pendingEvents;
      pendingToolCallStarts = flushed.pendingToolCallStarts ?? [];
      pendingRuntimeObservations = flushed.pendingRuntimeObservations ?? [];
      consecutiveFailures = flushed.consecutiveFailures;
      cursorResyncsThisFlush += 1;
      continue;
    }

    return formatConversationRunQueueFailure(flushed);
  }

  return {
    outcome: "flushed",
    latestEventId,
    latestExternalEventSequence,
  };
}

/** Create conversation run event queue controller. */
export function createConversationRunEventQueueController(input: {
  authToken: string;
  /** Host-owned renewable credential reader; ordinary callers retain the fixed token. */
  getAuthToken?: () => string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  latestEventId: number;
  latestExternalEventSequence: number;
  maxEventsPerBatch: number;
  maxBatchPayloadBytes?: number;
  maxCursorResyncsPerFlush?: number;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): ConversationRunEventQueueController {
  let latestEventId = input.latestEventId;
  let latestExternalEventSequence = input.latestExternalEventSequence;
  let pendingEvents: unknown[] = [];
  let pendingToolCallStarts: ConversationRunToolCallAdmissionStart[] = [];
  let pendingRuntimeObservations: ConversationRunRuntimeObservation[] = [];
  let consecutiveFailures = 0;
  let disabled = false;
  let disposed = false;
  let appendRequestCount = 0;
  const modelCallCaptureReceipts = createPrivateMap<string, AgentRunModelCallCaptureReceipt>();
  const toolCallAdmissionReceipts = createPrivateMap<string, AgentRunToolCallAdmissionReceipt>();
  let disableReason: ReturnType<
    ConversationRunEventQueueController["getSnapshot"]
  >["disableReason"];
  let flushTail: Promise<unknown> | null = null;

  function storeModelCallCaptureReceipts(receipts: AgentRunModelCallCaptureReceipt[]): void {
    for (const receipt of receipts) {
      const key = normalizeReceiptId(receipt.modelCallId);
      const existing = modelCallCaptureReceipts.get(key);
      if (existing) {
        if (
          existing.eventId === receipt.eventId &&
          normalizeReceiptId(existing.projectId) === normalizeReceiptId(receipt.projectId) &&
          normalizeReceiptId(existing.runId) === normalizeReceiptId(receipt.runId) &&
          ((!("kind" in existing) && !("kind" in receipt)) ||
            ("kind" in existing && "kind" in receipt &&
              existing.kind === receipt.kind && existing.requestSha256 === receipt.requestSha256))
        ) {
          continue;
        }
        throw new DurableRunEventPersistenceError(
          "Conflicting model call capture acknowledgement for already acknowledged call",
        );
      }
      modelCallCaptureReceipts.set(key, receipt);
    }
  }

  function storeToolCallAdmissionReceipts(receipts: AgentRunToolCallAdmissionReceipt[]): void {
    for (const receipt of receipts) {
      const key = normalizeReceiptId(receipt.occurrenceId);
      const existing = toolCallAdmissionReceipts.get(key);
      if (existing) {
        if (
          existing.admissionEventId === receipt.admissionEventId &&
          existing.startEventId === receipt.startEventId &&
          existing.toolCallId === receipt.toolCallId &&
          existing.publicToolCallId === receipt.publicToolCallId &&
          normalizeReceiptId(existing.projectId) === normalizeReceiptId(receipt.projectId) &&
          normalizeReceiptId(existing.runId) === normalizeReceiptId(receipt.runId)
        ) {
          continue;
        }
        throw new DurableRunEventPersistenceError(
          "Conflicting tool call admission acknowledgement for already acknowledged occurrence",
        );
      }
      toolCallAdmissionReceipts.set(key, receipt);
    }
  }

  async function flushOnce(abortSignal?: AbortSignal) {
    abortSignal?.throwIfAborted();
    if (disabled) {
      return {
        outcome: "idle" as const,
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: 0,
        consecutiveFailures,
        disabled,
      };
    }

    if (pendingEvents.length === 0) {
      return {
        outcome: "idle" as const,
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: 0,
        consecutiveFailures,
        disabled,
      };
    }

    const queuedEvents = pendingEvents;
    const queuedToolCallStarts = pendingToolCallStarts;
    const queuedRuntimeObservations = pendingRuntimeObservations;
    pendingEvents = [];
    pendingToolCallStarts = [];
    pendingRuntimeObservations = [];

    let flushed;
    try {
      flushed = await flushConversationRunEventQueue({
        authToken: input.authToken,
        getAuthToken: input.getAuthToken,
        apiUrl: input.apiUrl,
        conversationId: input.conversationId,
        runId: input.runId,
        canonicalRunId: input.canonicalRunId,
        latestEventId,
        latestExternalEventSequence,
        events: queuedEvents,
        toolCallStarts: queuedToolCallStarts,
        runtimeObservations: queuedRuntimeObservations,
        maxEventsPerBatch: input.maxEventsPerBatch,
        maxBatchPayloadBytes: input.maxBatchPayloadBytes,
        maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush ?? 3,
        consecutiveFailures,
        abortSignal,
        fetch: input.fetch,
        onAppendRequest: () => {
          appendRequestCount += 1;
        },
        onModelCallCaptureReceipts: storeModelCallCaptureReceipts,
        onToolCallAdmissionReceipts: storeToolCallAdmissionReceipts,
      });
    } catch (error) {
      if (!disposed) {
        pendingEvents = [...queuedEvents, ...pendingEvents];
        pendingToolCallStarts = [
          ...queuedToolCallStarts,
          ...shiftToolCallAdmissionStarts(pendingToolCallStarts, queuedEvents.length),
        ];
        pendingRuntimeObservations = [
          ...queuedRuntimeObservations,
          ...shiftRuntimeObservations(pendingRuntimeObservations, queuedEvents.length),
        ];
      }
      throw error;
    }

    if (disposed) {
      return {
        outcome: "idle" as const,
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: 0,
        consecutiveFailures,
        disabled: true,
      };
    }

    latestEventId = flushed.latestEventId;
    latestExternalEventSequence = flushed.latestExternalEventSequence;

    if (flushed.outcome === "flushed") {
      consecutiveFailures = 0;
      return {
        outcome: "flushed" as const,
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: pendingEvents.length,
        consecutiveFailures,
        disabled,
      };
    }

    if (flushed.outcome === "stopped") {
      pendingEvents = [];
      pendingToolCallStarts = [];
      pendingRuntimeObservations = [];
      disabled = true;
      disableReason = flushed.disableReason;
      return {
        outcome: "stopped" as const,
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: 0 as const,
        consecutiveFailures,
        disabled: true as const,
        ...(flushed.disableReason ? { disableReason: flushed.disableReason } : {}),
      };
    }

    pendingEvents = [...flushed.pendingEvents, ...pendingEvents];
    pendingToolCallStarts = [
      ...(flushed.pendingToolCallStarts ?? []),
      ...shiftToolCallAdmissionStarts(pendingToolCallStarts, flushed.pendingEvents.length),
    ];
    pendingRuntimeObservations = [
      ...(flushed.pendingRuntimeObservations ?? []),
      ...shiftRuntimeObservations(pendingRuntimeObservations, flushed.pendingEvents.length),
    ];
    consecutiveFailures = flushed.consecutiveFailures;
    return {
      outcome: "retry_scheduled" as const,
      latestEventId,
      latestExternalEventSequence,
      pendingEventCount: pendingEvents.length,
      consecutiveFailures,
      disabled: false as const,
      errorMessage: flushed.errorMessage,
      ...(flushed.retryCause ? { retryCause: flushed.retryCause } : {}),
    };
  }

  return {
    enqueue(events, options) {
      if (disposed || disabled || events.length === 0) {
        return;
      }

      pendingToolCallStarts = [
        ...pendingToolCallStarts,
        ...shiftToolCallAdmissionStarts(options?.toolCallStarts, pendingEvents.length),
      ];
      pendingRuntimeObservations = [
        ...pendingRuntimeObservations,
        ...shiftRuntimeObservations(options?.runtimeObservations, pendingEvents.length),
      ];
      pendingEvents.push(...events);
    },
    takeModelCallCaptureReceipt(modelCallId) {
      const key = normalizeReceiptId(modelCallId);
      const receipt = modelCallCaptureReceipts.get(key);
      if (receipt) {
        modelCallCaptureReceipts.delete(key);
      }
      return receipt;
    },
    takeToolCallAdmissionReceipt(occurrenceId) {
      const key = normalizeReceiptId(occurrenceId);
      const receipt = toolCallAdmissionReceipts.get(key);
      if (receipt) {
        toolCallAdmissionReceipts.delete(key);
      }
      return receipt;
    },
    flush(options) {
      // Serialize overlapping flushes: a second call while one is still
      // awaiting the network would read stale cursors and burn resync budget
      // on a self-inflicted cursor mismatch. Start synchronously when idle so
      // events enqueued right after flush() still hit the in-flight merge
      // path.
      const result = flushTail === null
        ? flushOnce(options?.abortSignal)
        : flushTail.then(() => flushOnce(options?.abortSignal));
      const tail = result.catch(() => {});
      flushTail = tail;
      void tail.then(() => {
        if (flushTail === tail) {
          flushTail = null;
        }
      });
      return result;
    },
    getSnapshot() {
      return {
        latestEventId,
        latestExternalEventSequence,
        pendingEventCount: pendingEvents.length,
        consecutiveFailures,
        disabled,
        appendRequestCount,
        ...(disableReason ? { disableReason } : {}),
      };
    },
    dispose() {
      disposed = true;
      disabled = true;
      pendingEvents = [];
      pendingToolCallStarts = [];
      modelCallCaptureReceipts.clear();
      toolCallAdmissionReceipts.clear();
    },
  };
}

async function waitForConversationRunPoll(
  ms: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (ms <= 0 || abortSignal?.aborted) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timeoutId = setTimeout(() => {
      abortSignal?.removeEventListener("abort", resolveOnAbort);
      resolve();
    }, ms);

    const resolveOnAbort = () => {
      clearTimeout(timeoutId);
      abortSignal?.removeEventListener("abort", resolveOnAbort);
      resolve();
    };

    abortSignal?.addEventListener("abort", resolveOnAbort, { once: true });
  });
}

/** Operation name of the canonical run finalize and cancel requests. */
export const FINALIZE_CANONICAL_RUN_OPERATION = "Finalize canonical durable run";

/**
 * A non-2xx control-plane response. The message carries only the operation and
 * status. The raw response body stays in `detail` and must never be shown to
 * users or logged; log only `operation` and `responseStatus`.
 */
export class ControlPlaneResponseError extends VeryfrontError {
  constructor(readonly operation: string, readonly responseStatus: number, body: string) {
    super(`${operation} failed (${responseStatus})`, {
      slug: NETWORK_ERROR.slug,
      category: NETWORK_ERROR.category,
      status: NETWORK_ERROR.status,
      title: NETWORK_ERROR.title,
      suggestion: NETWORK_ERROR.suggestion,
      detail: `${operation} failed (${responseStatus}): ${body}`,
    });
    this.name = "ControlPlaneResponseError";
  }
}

async function controlPlaneJson<T>(input: {
  authToken: string;
  url: string;
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  responseSchema: Schema<T>;
  operation: string;
  abortSignal?: AbortSignal;
  fetch?: ConversationRunApiFetch;
}): Promise<T> {
  if (input.abortSignal?.aborted) {
    throw new DOMException("This operation was aborted", "AbortError");
  }

  const timedAbort = createTimedAbortSignal(AGENT_RUN_API_TIMEOUT_MS, input.abortSignal);

  // The timed abort must stay armed while the body is read: a server that
  // stalls mid-body would otherwise hang past the timeout.
  try {
    const response = await resolveConversationRunFetch(input.fetch)(input.url, {
      method: input.method ?? "GET",
      headers: {
        Authorization: `Bearer ${input.authToken}`,
        "Content-Type": "application/json",
        ...input.headers,
      },
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      signal: timedAbort.signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new ControlPlaneResponseError(
        input.operation,
        response.status,
        body || response.statusText,
      );
    }

    return input.responseSchema.parse(await response.json());
  } catch (error) {
    if (
      timedAbort.signal.aborted &&
      !timedAbort.wasAbortedByCaller()
    ) {
      throw TIMEOUT_ERROR.create({
        detail: `${input.operation} timed out after ${AGENT_RUN_API_TIMEOUT_MS}ms`,
      });
    }
    throw error;
  } finally {
    timedAbort.cleanup();
  }
}

/** @deprecated Use getCanonicalRunStatus with the canonical UUID. Legacy projection reads are removed. */
export async function getConversationRun(input: {
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<ConversationRunProjection> {
  void input;
  throw new Error(
    "Legacy durable projection reads were removed. Use getCanonicalRunStatus with the canonical UUID; append cursors are supplied by admission and authenticated append receipts.",
  );
}

/** Read lifecycle state without inventing durable append cursors absent from the public resource. */
export async function getCanonicalRunStatus(input: {
  authToken: string;
  apiUrl: string;
  runId: string;
  canonicalRunId?: string;
  abortSignal?: AbortSignal;
  fetch?: ConversationRunApiFetch;
}): Promise<Pick<ConversationRunProjection, "runId" | "status">> {
  const canonicalRunId = input.canonicalRunId ?? input.runId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonicalRunId)) {
    throw new Error("Canonical run identity is required for status polling");
  }
  const run = await controlPlaneJson({
    authToken: input.authToken,
    url: `${input.apiUrl}/runs/${canonicalRunId}`,
    responseSchema: FinalizedCanonicalRunSchema,
    operation: "Read run lifecycle state",
    abortSignal: input.abortSignal,
    fetch: input.fetch,
  });
  if (run.id !== canonicalRunId) throw new Error("Run response identity mismatch");
  return { runId: input.runId, status: run.status === "waiting" ? "waiting_for_tool" : run.status };
}

function shouldStopConversationRunPoll(
  abortSignal: AbortSignal | undefined,
  error: unknown,
): boolean {
  if (abortSignal?.aborted) return true;
  return error instanceof DOMException && error.name === "AbortError";
}

/** Monitor conversation run status helper. */
export async function monitorConversationRunStatus(input: {
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  abortSignal?: AbortSignal;
  pollIntervalMs: number;
  onTerminal: (error: ConversationRunTerminalStateError) => void | Promise<void>;
  onPollError?: (error: unknown) => void | Promise<void>;
}): Promise<void> {
  while (!input.abortSignal?.aborted) {
    await waitForConversationRunPoll(input.pollIntervalMs, input.abortSignal);
    if (input.abortSignal?.aborted) {
      return;
    }

    let run: Pick<ConversationRunProjection, "runId" | "status">;
    try {
      run = await getCanonicalRunStatus({
        authToken: input.authToken,
        apiUrl: input.apiUrl,
        canonicalRunId: input.canonicalRunId,
        runId: input.runId,
        abortSignal: input.abortSignal,
      });
    } catch (error) {
      if (shouldStopConversationRunPoll(input.abortSignal, error)) {
        return;
      }

      await input.onPollError?.(error);
      continue;
    }

    if (isActiveConversationRunStatus(run.status)) {
      continue;
    }

    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      await input.onTerminal(
        new ConversationRunTerminalStateError(
          run,
          run.status,
        ),
      );
    }
    return;
  }
}

function normalizeModelCallCaptureWireReceipt(receipt: unknown): unknown {
  return getModelCallCaptureWireReceiptSchema().parse(receipt);
}

function normalizeModelCallCaptureWireReceipts(receipts: unknown): unknown {
  if (!Array.isArray(receipts)) return receipts;
  return receipts.map((receipt) => normalizeModelCallCaptureWireReceipt(receipt));
}

function normalizeAppendWireResponse(
  responseBody: unknown,
  canonicalRunId: string,
  input: Parameters<typeof appendConversationRunEvents>[0],
): unknown {
  if (typeof responseBody === "object" && responseBody !== null && "run_id" in responseBody) {
    const wireResponse = responseBody as Record<string, unknown>;
    if (
      typeof wireResponse.run_id !== "string" ||
      IntrinsicReflectApply(StringPrototypeToLowerCase, wireResponse.run_id, []) !==
        IntrinsicReflectApply(StringPrototypeToLowerCase, canonicalRunId, [])
    ) {
      throw new DurableRunEventPersistenceError(
        "Append receipt identifies a different canonical run",
      );
    }
    const hasRawModelCallCaptures = Object.hasOwn(wireResponse, "model_call_captures");
    const rawModelCallCaptures = wireResponse.model_call_captures;
    const hasRawToolCallAdmissions = Object.hasOwn(wireResponse, "tool_call_admissions");
    const rawToolCallAdmissions = wireResponse.tool_call_admissions;
    return {
      latestEventId: wireResponse.latest_event_id,
      latestExternalEventSequence: wireResponse.latest_external_event_sequence ??
        input.expectedPreviousExternalEventSequence,
      appendedCount: wireResponse.appended_count,
      ...(Object.hasOwn(wireResponse, "acknowledged_event_ids")
        ? { acknowledgedEventIds: wireResponse.acknowledged_event_ids }
        : {}),
      ...(hasRawModelCallCaptures
        ? {
          modelCallCaptures: normalizeModelCallCaptureWireReceipts(rawModelCallCaptures),
        }
        : {}),
      ...(hasRawToolCallAdmissions
        ? {
          toolCallAdmissions: Array.isArray(rawToolCallAdmissions)
            ? rawToolCallAdmissions.map((receipt) =>
              getToolCallAdmissionWireReceiptSchema().parse(receipt)
            )
            : rawToolCallAdmissions,
        }
        : {}),
      run: {
        runId: input.runId,
        conversationId: input.conversationId,
        latestEventId: wireResponse.latest_event_id,
        latestExternalEventSequence: wireResponse.latest_external_event_sequence ??
          input.expectedPreviousExternalEventSequence,
      },
    };
  }
  return responseBody;
}

function validateNormalizedAppendSidecars(
  normalizedEvents: unknown[],
  submittedToolCallAdmissionStarts: SubmittedToolCallAdmissionStart[],
  submittedRuntimeObservations: ConversationRunRuntimeObservation[],
): void {
  for (const start of submittedToolCallAdmissionStarts) {
    const normalizedEvent = normalizedEvents[start.eventIndex];
    if (
      !isToolCallStartEvent(normalizedEvent) ||
      normalizedEvent.toolCallId !== start.toolCallId
    ) {
      throw new DurableRunEventPersistenceError(
        "Tool call admission sidecar event_index changed during normalization",
      );
    }
  }
  for (const observation of submittedRuntimeObservations) {
    if (normalizedEvents[observation.eventIndex] === undefined) {
      throw new DurableRunEventPersistenceError(
        "Runtime observation sidecar event_index changed during normalization",
      );
    }
  }
}

function serializeConversationRunAppendRequest(
  input: Parameters<typeof appendConversationRunEvents>[0],
  requiresDurableCursor: boolean,
  submittedToolCallAdmissionStarts: SubmittedToolCallAdmissionStart[],
  submittedRuntimeObservations: ConversationRunRuntimeObservation[],
  normalizedEvents: unknown[],
): string {
  const requestBody = privateJsonStringify(
    {
      ...(input.expectedPreviousEventId !== undefined
        ? { expected_previous_event_id: input.expectedPreviousEventId }
        : {}),
      ...(!requiresDurableCursor && input.expectedPreviousExternalEventSequence !== undefined
        ? {
          expected_previous_external_event_sequence: input.expectedPreviousExternalEventSequence,
        }
        : {}),
      ...(submittedToolCallAdmissionStarts.length > 0
        ? { tool_call_starts: toWireToolCallAdmissionStarts(submittedToolCallAdmissionStarts) }
        : {}),
      ...(submittedRuntimeObservations.length > 0
        ? { runtime_observations: toWireRuntimeObservations(submittedRuntimeObservations) }
        : {}),
      events: normalizedEvents,
    },
    null,
    undefined,
    MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  );
  if (
    privateByteLength(encodePrivateText(requestBody)) >
      MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES
  ) {
    throw new DurableRunEventPersistenceError(
      "Run event append request exceeds the supported payload size",
    );
  }
  return requestBody;
}

/** Append conversation run events. */
export async function appendConversationRunEvents(input: {
  authToken: string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  expectedPreviousEventId?: number;
  expectedPreviousExternalEventSequence?: number;
  events: unknown[];
  toolCallStarts?: ConversationRunToolCallAdmissionStart[];
  runtimeObservations?: ConversationRunRuntimeObservation[];
  abortSignal?: AbortSignal;
  /** Host-owned transport used by trusted capability-backed callers. */
  fetch?: ConversationRunApiFetch;
}): Promise<AppendConversationRunEventsResponse> {
  if (input.abortSignal?.aborted) {
    throw new DOMException("This operation was aborted", "AbortError");
  }

  const canonicalRunId = input.canonicalRunId ?? input.runId;
  if (!UUID_PATTERN.test(canonicalRunId)) {
    throw new DurableRunEventPersistenceError(
      "Canonical run identity is required for event append",
    );
  }

  const submittedToolCallAdmissionStarts = readSubmittedToolCallAdmissionStarts({
    events: input.events,
    toolCallStarts: input.toolCallStarts,
  });
  const submittedRuntimeObservations = readSubmittedRuntimeObservations({
    events: input.events,
    runtimeObservations: input.runtimeObservations,
  });
  const normalizedEvents = normalizeAppendEvents({
    events: input.events,
    hasPrivateSidecars: submittedToolCallAdmissionStarts.length > 0 ||
      submittedRuntimeObservations.length > 0,
  });
  validateNormalizedAppendSidecars(
    normalizedEvents,
    submittedToolCallAdmissionStarts,
    submittedRuntimeObservations,
  );
  let appendEndpoint: "events" | "embedding-contexts";
  try {
    appendEndpoint = selectRunEventAppendEndpoint(normalizedEvents);
  } catch (error) {
    throw new InvalidConversationRunEventBatchError(error);
  }
  if (
    appendEndpoint === "embedding-contexts" &&
    (submittedToolCallAdmissionStarts.length > 0 || submittedRuntimeObservations.length > 0)
  ) {
    throw new InvalidConversationRunEventBatchError(
      new Error("Embedding context append cannot include sidecars"),
    );
  }
  const submittedModelCallCaptureIds = readSubmittedModelCallCaptureIds(normalizedEvents);
  requireUniqueSubmittedModelCallCaptureIds(submittedModelCallCaptureIds);
  const requiresDurableCursor = normalizedEvents.some(isPrivateConversationRunEvent);
  const isPurePrivateEventBatch = normalizedEvents.length > 0 &&
    normalizedEvents.every(isPrivateConversationRunEvent);
  if (requiresDurableCursor && input.expectedPreviousEventId === undefined) {
    throw new DurableRunEventPersistenceError(
      "Private run event append requires expected_previous_event_id",
    );
  }
  // The API omits the external cursor from pure-private receipts, so the
  // caller's known cursor is the only way to return a total result. Fail
  // before sending rather than reporting a committed append as failed.
  if (isPurePrivateEventBatch && input.expectedPreviousExternalEventSequence === undefined) {
    throw new DurableRunEventPersistenceError(
      "Private run event append requires the caller's external event sequence",
    );
  }

  const timedAbort = createTimedAbortSignal(AGENT_RUN_API_TIMEOUT_MS, input.abortSignal);
  let accepted = false;
  let appendSpan: Span | undefined;

  // The timed abort must stay armed while the body is read: a server that
  // stalls mid-body would otherwise hang past the timeout.
  try {
    if (isGlobalTracerProviderInstalled()) {
      const types = mapPrivateArray(normalizedEvents, (event) => {
        const type = typeof event === "object" && event !== null
          ? getOwnDataDescriptor(event, "type")?.value
          : undefined;
        return APPEND_TRACE_EVENT_TYPES.has(type)
          ? type
          : getCanonicalPrivateConversationRunEventType(event) ?? "unknown";
      });
      appendSpan = trace.getTracer("veryfront.agent.conversation").startSpan(
        "chat.appendRunEvents",
        {
          attributes: {
            "run.event.count": normalizedEvents.length,
            "run.event.types": [...createPrivateSet(types)],
            "run.observation.kinds": [
              ...createPrivateSet(mapPrivateArray(submittedRuntimeObservations, (item) => {
                const kind = getOwnDataDescriptor(item.observation, "kind")?.value;
                return APPEND_TRACE_OBSERVATION_KINDS.has(kind) ? kind as string : "unknown";
              })),
            ],
          },
        },
      );
    }
    const requestBody = serializeConversationRunAppendRequest(
      input,
      requiresDurableCursor,
      submittedToolCallAdmissionStarts,
      submittedRuntimeObservations,
      normalizedEvents,
    );
    const response = await resolveConversationRunFetch(input.fetch)(
      `${input.apiUrl}/runs/${canonicalRunId}/${appendEndpoint}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.authToken}`,
          "Content-Type": "application/json",
        },
        body: requestBody,
        signal: timedAbort.signal,
      },
    );

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const parsedError = parseAppendConversationRunEventsError(body);
      throw new AppendConversationRunEventsError({
        status: response.status,
        cursor: readAppendCursorHeaders(response.headers),
        detail: parsedError.detail,
        slug: parsedError.slug,
        statusText: response.statusText,
      });
    }

    accepted = true;
    let responseBody = await response.json();
    responseBody = normalizeAppendWireResponse(responseBody, canonicalRunId, input);
    // Pure private-event appends do not advance the external cursor and the API
    // intentionally omits it. Preserve the caller's known cursor so the shared
    // queue result remains total; mixed batches return the advanced API value.
    if (isPurePrivateEventBatch && input.expectedPreviousExternalEventSequence !== undefined) {
      responseBody = backfillPurePrivateEventResponseCursor(
        responseBody,
        input.expectedPreviousExternalEventSequence,
      );
    }
    const parsed = getAppendConversationRunEventsResponseSchema().parse(responseBody);
    for (const receipt of parsed.modelCallCaptures ?? []) {
      if ((appendEndpoint === "embedding-contexts") !== ("kind" in receipt)) {
        throw new DurableRunEventPersistenceError(
          "Append receipt capture kind differs from its endpoint",
        );
      }
    }
    if (appendEndpoint === "embedding-contexts") {
      const captures = createPrivateMap<string, AgentRunModelCallCaptureReceipt>();
      for (const capture of parsed.modelCallCaptures ?? []) {
        captures.set(normalizeReceiptId(capture.modelCallId), capture);
      }
      for (const event of normalizedEvents) {
        if (
          !event || typeof event !== "object" || !("modelCallId" in event) ||
          typeof event.modelCallId !== "string" || !("embedding" in event)
        ) {
          throw new DurableRunEventPersistenceError("Submitted embedding capture is invalid");
        }
        const descriptor = readEmbeddingCallDescriptor(event.embedding);
        const modelCallId = normalizeReceiptId(event.modelCallId);
        const capture = captures.get(modelCallId);
        if (
          !descriptor || !capture || !("kind" in capture) || capture.kind !== "embedding" ||
          !("requestSha256" in capture) || capture.requestSha256 !== descriptor.requestSha256
        ) {
          throw new DurableRunEventPersistenceError(
            "Embedding append receipt hash differs from its submitted request",
          );
        }
      }
    }
    validateAppendModelCallCaptureReceipts({
      response: parsed,
      submittedModelCallIds: submittedModelCallCaptureIds,
      canonicalRunId,
    });
    validateAppendToolCallAdmissionReceipts({
      response: parsed,
      submittedStarts: submittedToolCallAdmissionStarts,
      canonicalRunId,
    });
    return parsed;
  } catch (error) {
    if (accepted) throw new InvalidConversationRunAppendAcknowledgementError(error);
    if (
      timedAbort.signal.aborted &&
      !timedAbort.wasAbortedByCaller()
    ) {
      throw TIMEOUT_ERROR.create({
        detail: `Append conversation run events timed out after ${AGENT_RUN_API_TIMEOUT_MS}ms`,
      });
    }
    throw error;
  } finally {
    timedAbort.cleanup();
    appendSpan?.end();
  }
}

/** @deprecated Use canonical POST /runs admission and its API-issued runtime descriptor. */
export async function createConversationAgentRun(
  input: CreateConversationAgentRunInput,
): Promise<ConversationRunProjection> {
  void input;
  throw new Error(
    "Standalone durable self-admission was removed. Create a canonical run through POST /runs and execute only the API-issued durable_root_run descriptor; local inherited children require the bound admission capability.",
  );
}

/** Require the private exact-run finalizer instead of falling back to a credential-free request. */
export function requireBoundConversationAgentRunFinalizer(
  finalize: BoundConversationAgentRunFinalizer | undefined,
): BoundConversationAgentRunFinalizer {
  if (!finalize) throw new Error("Current run terminal authority is required");
  return finalize;
}

function conversationAgentRunTerminalBody(
  input: FinalizeConversationAgentRunInput,
  cancelled: boolean,
) {
  if (cancelled) return undefined;
  if (input.status === "completed") {
    return {
      status: "completed",
      ...(input.output !== undefined ? { output: input.output } : {}),
      ...(input.finalText !== undefined ? { final_text: input.finalText } : {}),
    };
  }
  return {
    status: "failed",
    error: {
      code: input.terminalErrorCode ?? "RUNTIME_FAILED",
      message: input.terminalErrorMessage ?? "Runtime execution failed",
    },
  };
}

/** Finalize conversation agent run helper. */
export async function finalizeConversationAgentRun(
  input: FinalizeConversationAgentRunInput,
): Promise<void> {
  const route = terminalRoute(input.terminalAuthToken, input.runId);
  const cancelled = input.status === "cancelled";
  await controlPlaneJson({
    authToken: input.authToken,
    url: `${input.apiUrl}/runs/${route.id}/${cancelled ? "cancel" : "finalize"}`,
    method: "POST",
    headers: {
      "X-Veryfront-Run-Terminal-Token": input.terminalAuthToken,
      "Idempotency-Key": `runtime-terminal:${await computeHash(
        `${route.id}:${route.generation}:${input.status}`,
      )}`,
    },
    body: conversationAgentRunTerminalBody(input, cancelled),
    responseSchema: FinalizedCanonicalRunSchema,
    operation: FINALIZE_CANONICAL_RUN_OPERATION,
    fetch: input.fetch,
  });
}
