import {
  MAX_STEPS_REACHED_ERROR_CODE,
  MAX_STEPS_REACHED_ERROR_MESSAGE,
  MAX_STEPS_REACHED_METADATA_KEY,
  RUN_STEP_BUDGET_FINISH_REASON,
} from "../runtime/run-step-budget.ts";
import {
  primordialArrayFilter,
  primordialArrayFlatMap,
  primordialArrayIndexOf,
  primordialArrayMap,
  primordialArrayPush,
  primordialArrayValues,
} from "#veryfront/platform/compat/primordials/array.ts";
import {
  encodePrivateText,
  privateTextCharCodeAt,
  privateTextEndsWith,
  privateTextSlice,
  privateTextSplit,
  privateTextStartsWith,
} from "#veryfront/security/private-text.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
} from "../conversation/run-event-limits.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { AgentResponse } from "../types.ts";
import {
  buildNativeRunEventFrame,
  buildRuntimeEventRecordedEvent,
  DELEGATED_APPROVAL_PARK_DATA_EVENT_NAME,
} from "./native-run-events.ts";
import { isToolResultErrorOutput } from "#veryfront/tool/result.ts";
import { normalizeToolDisplay } from "#veryfront/tool/display.ts";
import { getStepIdentity } from "../streaming/step-identity.ts";
import { readStructuredAgentOutput } from "../output-schema.ts";
import { type CreditLimit, isCreditLimitKind } from "#veryfront/chat/credit-limit.ts";

// Project code can replace globals before runtime observations are stamped.
// Keep the timing path on load-time captures.
const objectHasOwn = Object.hasOwn;
const mathMax = Math.max;
const mathMin = Math.min;
const mathRound = Math.round;
const numberIsFinite = Number.isFinite;
const numberIsInteger = Number.isInteger;
const numberToString = Number.prototype.toString;
const numberMaxValue = Number.MAX_VALUE;
const ArrayIsArray = Array.isArray;
const objectKeys = Object.keys;
const objectAssign = Object.assign;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const intrinsicCrypto = crypto;
const cryptoRandomUUID = intrinsicCrypto.randomUUID;
const intrinsicPerformance = performance;
const performanceNow = intrinsicPerformance.now;
const intrinsicDate = Date;
const dateNow = intrinsicDate.now;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const JSON_VALUE_MAX_STRING_BYTES = 1024 * 1024;
const MESSAGE_FINISH_OBJECT_STRING_TRUNCATED_SUFFIX = "… [truncated]";
const MESSAGE_FINISH_OBJECT_MAX_DEPTH = 32;
const MESSAGE_FINISH_OBJECT_MAX_ARRAY_ITEMS = 100;
const MESSAGE_FINISH_OBJECT_MAX_OBJECT_KEYS = 100;
const MESSAGE_FINISH_OBJECT_MAX_OUTPUT_BYTES = JSON_VALUE_MAX_STRING_BYTES;
const MESSAGE_FINISH_OBJECT_MAX_KEY_BYTES = 16 * 1024;
const MESSAGE_FINISH_OBJECT_MAX_NODES = 50_000;
const MESSAGE_FINISH_OBJECT_UNSUPPORTED_ACCESSOR = "[unsupported accessor]";
const MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET = "[truncated message-finish object budget]";

function randomUUID(): string {
  return reflectApply(cryptoRandomUUID, intrinsicCrypto, []) as string;
}

function defaultNowMs(): number {
  return reflectApply(performanceNow, intrinsicPerformance, []) as number;
}

function defaultEpochMs(): number {
  return reflectApply(dateNow, intrinsicDate, []) as number;
}

/**
 * Event emitted for AG-UI runtime stream. A message-finish producer sets
 * objectEncoding to "snapshot" only for a generated capture envelope.
 */
export type AgUiRuntimeStreamEvent = Record<string, unknown> & { type: string };

/** Public API contract for AG-UI run finished metadata. */
export interface AgUiRunFinishedMetadata {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation1hInputTokens?: number;
  cacheReadInputTokens?: number;
  reasoningTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  costUsd?: number;
  providerInputCostUsd?: number;
  providerOutputCostUsd?: number;
  providerCostUsd?: number;
  veryfrontInputChargeUsd?: number;
  veryfrontOutputChargeUsd?: number;
  veryfrontChargeUsd?: number;
  veryfrontBilledUsd?: number;
  costCredits?: number;
  costSource?: "gateway" | "missing" | "partial";
  billingMode?: "direct" | "deferred";
  finishReason?: string;
  usageCaptureStatus?: "complete" | "partial" | "missing";
}

/** State for AG-UI encoder. */
export interface AgUiEncoderState {
  messageId: string | null;
  textOpen: boolean;
  activeTextContentId: string | null;
  textContentIndex: number;
  reasoningMessageId: string | null;
  /**
   * Producer-owned reasoning segment id for the currently open reasoning span.
   * Optional so state objects built before this field existed stay valid.
   */
  activeReasoningContentId?: string | null;
  /**
   * How many reasoning spans have opened in this run. Optional so a state
   * object built before this counter existed stays valid; absent reads as 0.
   */
  reasoningSpanIndex?: number;
  activeStepName: string | null;
  activeStepId?: string | null;
  stepCount: number;
  streamedToolInputIds: Set<string>;
  /**
   * Tool calls whose `ToolCallStart` has been emitted but not yet closed with
   * a `ToolCallEnd`. Distinct from `streamedToolInputIds`, which tracks
   * whether any args were streamed, not whether the call is still open.
   *
   * Optional, and populated lazily, so a state object built against the shape
   * this type had before the tracker existed stays valid — the same reason
   * `reasoningSpanIndex` above is optional. This type is re-exported from
   * `veryfront/agent`, so a required field would crash existing callers on the
   * first `tool-input-start`.
   */
  openToolCallIds?: Set<string>;
  sawVisibleOutput: boolean;
  sawTerminalError: boolean;
  /** A manual pause closes the transport while execution waits for resume. */
  manuallyPaused?: boolean;
  /**
   * JSON snapshot of the `message-finish` structured output, reported as the
   * `RunFinished` result so the event and the stored run output never carry
   * values JSON cannot represent. Optional for the same compatibility reason
   * as `openToolCallIds`.
   */
  finishObject?: { value: unknown };
  metadata: AgUiRunFinishedMetadata;
  /**
   * Clock for `elapsedMs`, and the run-relative anchor it measures from. Absent
   * only when a caller opts out; see `createAgUiEncoderState`.
   */
  nowMs?: () => number;
  startedMs?: number;
  /**
   * Wall clock for `emittedAt`, in epoch milliseconds. Separate from `nowMs`
   * because the two answer different questions and fail differently:
   * `elapsedMs` is monotonic and safe for durations inside one run, while
   * `emittedAt` is comparable across events, runs and services but can move
   * backwards if the host clock is adjusted.
   */
  epochMs?: () => number;
}

/** Options for create AG-UI encoder state. */
export interface AgUiEncoderStateOptions {
  /**
   * Clock used to stamp `elapsedMs`. Defaults to `performance.now`. Pass null
   * to omit the stamp, which keeps exact-payload assertions deterministic.
   */
  nowMs?: (() => number) | null;
  /**
   * Wall clock used to stamp `emittedAt`, in epoch milliseconds. Defaults to
   * `Date.now`. Pass null to omit the stamp.
   */
  epochMs?: (() => number) | null;
  startedMs?: number;
}

/** Event emitted for AG-UI encoded. */
export interface AgUiEncodedEvent {
  event: string;
  payload: Record<string, unknown>;
}

/** State for create AG-UI encoder. */
export function createAgUiEncoderState(
  options: AgUiEncoderStateOptions = {},
): AgUiEncoderState {
  // Clocked by default. This state is built at three separate composition
  // roots, so an opt-in clock only has to be forgotten once to lose elapsedMs
  // for every run -- which is exactly what happened twice before.
  const nowMs = options.nowMs === null ? undefined : options.nowMs ?? defaultNowMs;
  const epochMs = options.epochMs === null ? undefined : options.epochMs ?? defaultEpochMs;
  return {
    ...(nowMs ? { nowMs, startedMs: options.startedMs ?? nowMs() } : {}),
    ...(epochMs ? { epochMs } : {}),
    messageId: null,
    textOpen: false,
    activeTextContentId: null,
    textContentIndex: 0,
    reasoningMessageId: null,
    activeReasoningContentId: null,
    reasoningSpanIndex: 0,
    activeStepName: null,
    activeStepId: null,
    stepCount: 0,
    streamedToolInputIds: createPrivateSet<string>(),
    openToolCallIds: createPrivateSet<string>(),
    sawVisibleOutput: false,
    sawTerminalError: false,
    metadata: {},
  };
}

function serializeToolInput(input: unknown): string {
  const serialized = privateJsonStringify(
    input ?? {},
    null,
    undefined,
    MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  );
  if (serialized === undefined) throw new TypeError("Observed tool input is not JSON data");
  return serialized;
}

function getMessageId(state: AgUiEncoderState, event: AgUiRuntimeStreamEvent): string {
  if (typeof event.messageId === "string") {
    state.messageId = event.messageId;
    return event.messageId;
  }

  if (!state.messageId && typeof event.id === "string") {
    state.messageId = event.id;
  }

  if (!state.messageId) {
    state.messageId = randomUUID();
  }

  return state.messageId;
}

// A reasoning span is identified by its position in the run, not by the
// provider's part id. Providers restart part ids at `reasoning-0` on every step,
// so a part-id-derived id collides across every span of a multi-step run.
// Ordinals also match the scheme veryfront-api uses when it rebuilds these
// events for snapshots and terminal replay, so one span keeps one id whichever
// path renders it.
function openReasoningMessageId(state: AgUiEncoderState): string {
  const index = state.reasoningSpanIndex ?? 0;
  state.reasoningSpanIndex = index + 1;
  state.reasoningMessageId = state.messageId
    ? `${state.messageId}:reasoning:${index}`
    : `reasoning:${index}`;
  return state.reasoningMessageId;
}

function getReasoningContentId(event: AgUiRuntimeStreamEvent): string | null {
  if (typeof event.contentId === "string" && event.contentId.length > 0) return event.contentId;
  if (typeof event.id === "string" && event.id.length > 0) return event.id;
  return null;
}

function getReasoningMessageId(
  state: AgUiEncoderState,
  intent: "open" | "continue",
): string {
  // Deltas and ends belong to the span that is already open, whatever part id
  // they carry. Only a start — or a delta with nothing open — begins a new one.
  if (intent === "continue" && state.reasoningMessageId !== null) {
    return state.reasoningMessageId;
  }

  return openReasoningMessageId(state);
}

function getTextMessageIdentity(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): { messageId: string; contentId: string } {
  const previousMessageId = state.messageId;
  const explicitMessageId = typeof event.messageId === "string" && event.messageId.length > 0
    ? event.messageId
    : null;
  const messageId = getMessageId(state, event);
  const explicitContentId = typeof event.contentId === "string" && event.contentId.length > 0
    ? event.contentId
    : null;
  const eventId = typeof event.id === "string" && event.id.length > 0 ? event.id : null;
  const contentId = explicitContentId ??
    (eventId && eventId !== messageId && (explicitMessageId || previousMessageId)
      ? eventId
      : null) ??
    (state.textOpen && state.activeTextContentId ? state.activeTextContentId : null) ??
    `text:${state.textContentIndex++}`;

  return {
    messageId,
    contentId,
  };
}

function getCandidateTextMessageIdentity(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): { messageId: string | null; contentId: string | null } {
  const explicitMessageId = typeof event.messageId === "string" && event.messageId.length > 0
    ? event.messageId
    : null;
  const messageId = explicitMessageId ?? state.messageId ??
    (typeof event.id === "string" && event.id.length > 0 ? event.id : null);
  const explicitContentId = typeof event.contentId === "string" && event.contentId.length > 0
    ? event.contentId
    : null;
  const eventId = typeof event.id === "string" && event.id.length > 0 ? event.id : null;
  const contentId = explicitContentId ??
    (eventId && messageId && eventId !== messageId && (explicitMessageId || state.messageId)
      ? eventId
      : null) ??
    state.activeTextContentId;

  return { messageId, contentId };
}

function isActiveTextIdentity(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): boolean {
  const identity = getCandidateTextMessageIdentity(state, event);
  return identity.messageId === state.messageId && identity.contentId === state.activeTextContentId;
}

function nextStep(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): { stepName: string; stepId: string } {
  state.stepCount += 1;
  state.activeStepName = `step-${state.stepCount}`;
  state.activeStepId = getStepIdentity(event) ?? randomUUID();
  return { stepName: state.activeStepName, stepId: state.activeStepId };
}

function finishStep(state: AgUiEncoderState): { stepName: string; stepId?: string } {
  const stepName = state.activeStepName ?? `step-${mathMax(state.stepCount, 1)}`;
  const stepId = state.activeStepId ?? undefined;
  state.activeStepName = null;
  state.activeStepId = null;
  return {
    stepName,
    ...(stepId !== undefined ? { stepId } : {}),
  };
}

function applyDataMetadata(state: AgUiEncoderState, event: AgUiRuntimeStreamEvent): void {
  const data = event.data && typeof event.data === "object" && !ArrayIsArray(event.data)
    ? event.data as Record<string, unknown>
    : event;

  if (typeof data.model === "string") {
    state.metadata.model = data.model;
    const provider = privateTextSplit(data.model, "/")[0];
    if (provider) {
      state.metadata.provider = provider;
    }
  }
}

function applyResponseCacheTokenMetadata(
  state: AgUiEncoderState,
  response: AgentResponse,
): void {
  if (typeof response.usage!.cachedInputTokens === "number") {
    state.metadata.cachedInputTokens = response.usage!.cachedInputTokens;
  } else if (typeof response.usage!.cacheReadInputTokens === "number") {
    state.metadata.cachedInputTokens = response.usage!.cacheReadInputTokens;
  }
  if (typeof response.usage!.cacheCreationInputTokens === "number") {
    state.metadata.cacheCreationInputTokens = response.usage!.cacheCreationInputTokens;
  }
  if (typeof response.usage!.cacheCreation1hInputTokens === "number") {
    state.metadata.cacheCreation1hInputTokens = response.usage!.cacheCreation1hInputTokens;
  }
  if (typeof response.usage!.cacheReadInputTokens === "number") {
    state.metadata.cacheReadInputTokens = response.usage!.cacheReadInputTokens;
  }
  if (typeof response.usage!.reasoningTokens === "number") {
    state.metadata.reasoningTokens = response.usage!.reasoningTokens;
  }
}

function applyResponseUsageBillingMetadata(
  state: AgUiEncoderState,
  usage: NonNullable<AgentResponse["usage"]> & AgUiRunFinishedMetadata,
): void {
  if (typeof usage.billableInputTokens === "number") {
    state.metadata.billableInputTokens = usage.billableInputTokens;
  }
  if (typeof usage.billableOutputTokens === "number") {
    state.metadata.billableOutputTokens = usage.billableOutputTokens;
  }
  if (typeof usage.costUsd === "number") {
    state.metadata.costUsd = usage.costUsd;
  }
  if (typeof usage.providerInputCostUsd === "number") {
    state.metadata.providerInputCostUsd = usage.providerInputCostUsd;
  }
  if (typeof usage.providerOutputCostUsd === "number") {
    state.metadata.providerOutputCostUsd = usage.providerOutputCostUsd;
  }
  if (typeof usage.providerCostUsd === "number") {
    state.metadata.providerCostUsd = usage.providerCostUsd;
  }
  if (typeof usage.veryfrontInputChargeUsd === "number") {
    state.metadata.veryfrontInputChargeUsd = usage.veryfrontInputChargeUsd;
  }
  if (typeof usage.veryfrontOutputChargeUsd === "number") {
    state.metadata.veryfrontOutputChargeUsd = usage.veryfrontOutputChargeUsd;
  }
  if (typeof usage.veryfrontChargeUsd === "number") {
    state.metadata.veryfrontChargeUsd = usage.veryfrontChargeUsd;
  }
  if (typeof usage.veryfrontBilledUsd === "number") {
    state.metadata.veryfrontBilledUsd = usage.veryfrontBilledUsd;
  }
  if (typeof usage.costCredits === "number") {
    state.metadata.costCredits = usage.costCredits;
  }
}

function applyResponseProviderCostMetadata(
  state: AgUiEncoderState,
  metadata: AgentResponse["metadata"] | undefined,
): void {
  const costUsd = metadata?.costUsd;
  if (typeof costUsd === "number" && numberIsFinite(costUsd) && costUsd >= 0) {
    state.metadata.costUsd = costUsd;
  }
  const providerCostUsd = metadata?.providerCostUsd;
  if (
    typeof providerCostUsd === "number" && numberIsFinite(providerCostUsd) && providerCostUsd >= 0
  ) {
    state.metadata.providerCostUsd = providerCostUsd;
  }
  const providerInputCostUsd = metadata?.providerInputCostUsd;
  if (
    typeof providerInputCostUsd === "number" && numberIsFinite(providerInputCostUsd) &&
    providerInputCostUsd >= 0
  ) {
    state.metadata.providerInputCostUsd = providerInputCostUsd;
  }
  const providerOutputCostUsd = metadata?.providerOutputCostUsd;
  if (
    typeof providerOutputCostUsd === "number" && numberIsFinite(providerOutputCostUsd) &&
    providerOutputCostUsd >= 0
  ) {
    state.metadata.providerOutputCostUsd = providerOutputCostUsd;
  }
}

function applyResponseVeryfrontCostMetadata(
  state: AgUiEncoderState,
  metadata: AgentResponse["metadata"] | undefined,
): void {
  const veryfrontChargeUsd = metadata?.veryfrontChargeUsd;
  if (
    typeof veryfrontChargeUsd === "number" && numberIsFinite(veryfrontChargeUsd) &&
    veryfrontChargeUsd >= 0
  ) {
    state.metadata.veryfrontChargeUsd = veryfrontChargeUsd;
  }
  const veryfrontInputChargeUsd = metadata?.veryfrontInputChargeUsd;
  if (
    typeof veryfrontInputChargeUsd === "number" && numberIsFinite(veryfrontInputChargeUsd) &&
    veryfrontInputChargeUsd >= 0
  ) {
    state.metadata.veryfrontInputChargeUsd = veryfrontInputChargeUsd;
  }
  const veryfrontOutputChargeUsd = metadata?.veryfrontOutputChargeUsd;
  if (
    typeof veryfrontOutputChargeUsd === "number" && numberIsFinite(veryfrontOutputChargeUsd) &&
    veryfrontOutputChargeUsd >= 0
  ) {
    state.metadata.veryfrontOutputChargeUsd = veryfrontOutputChargeUsd;
  }
  const veryfrontBilledUsd = metadata?.veryfrontBilledUsd;
  if (
    typeof veryfrontBilledUsd === "number" && numberIsFinite(veryfrontBilledUsd) &&
    veryfrontBilledUsd >= 0
  ) {
    state.metadata.veryfrontBilledUsd = veryfrontBilledUsd;
  }
}

function applyResponseAccountingMetadata(
  state: AgUiEncoderState,
  metadata: AgentResponse["metadata"] | undefined,
): void {
  const costCredits = metadata?.costCredits;
  if (typeof costCredits === "number" && numberIsFinite(costCredits) && costCredits >= 0) {
    state.metadata.costCredits = costCredits;
  }
  const billableInputTokens = metadata?.billableInputTokens;
  if (
    typeof billableInputTokens === "number" && numberIsFinite(billableInputTokens) &&
    billableInputTokens >= 0
  ) {
    state.metadata.billableInputTokens = billableInputTokens;
  }
  const billableOutputTokens = metadata?.billableOutputTokens;
  if (
    typeof billableOutputTokens === "number" && numberIsFinite(billableOutputTokens) &&
    billableOutputTokens >= 0
  ) {
    state.metadata.billableOutputTokens = billableOutputTokens;
  }
}

function applyResponseMetadata(
  state: AgUiEncoderState,
  response: AgentResponse | null,
): void {
  if (!response) return;

  if (response.usage) {
    state.metadata.inputTokens = response.usage.promptTokens;
    state.metadata.outputTokens = response.usage.completionTokens;
    state.metadata.totalTokens = response.usage.totalTokens;
    const usage = response.usage as typeof response.usage & AgUiRunFinishedMetadata;
    applyResponseCacheTokenMetadata(state, response);
    applyResponseUsageBillingMetadata(state, usage);
    if (usage.costSource) {
      state.metadata.costSource = usage.costSource;
    }
    if (usage.billingMode) {
      state.metadata.billingMode = usage.billingMode;
    }
    if (usage.usageCaptureStatus) {
      state.metadata.usageCaptureStatus = usage.usageCaptureStatus;
    }
  }

  const metadata = response.metadata && typeof response.metadata === "object"
    ? response.metadata
    : undefined;
  const finishReason = metadata?.finishReason;
  if (typeof finishReason === "string") {
    state.metadata.finishReason = finishReason;
  }
  applyResponseProviderCostMetadata(state, metadata);
  applyResponseVeryfrontCostMetadata(state, metadata);
  applyResponseAccountingMetadata(state, metadata);
  const costSource = metadata?.costSource;
  if (costSource === "gateway" || costSource === "missing" || costSource === "partial") {
    state.metadata.costSource = costSource;
  }
  const billingMode = metadata?.billingMode;
  if (billingMode === "direct" || billingMode === "deferred") {
    state.metadata.billingMode = billingMode;
  }
  const usageCaptureStatus = metadata?.usageCaptureStatus;
  if (
    usageCaptureStatus === "complete" ||
    usageCaptureStatus === "partial" ||
    usageCaptureStatus === "missing"
  ) {
    state.metadata.usageCaptureStatus = usageCaptureStatus;
  }
}

function readFiniteNonNegativeNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && numberIsFinite(value) && value >= 0 ? value : undefined;
}

function copyNumberMetadata(
  target: AgUiRunFinishedMetadata,
  usage: Record<string, unknown>,
  metadataKey: keyof Pick<
    AgUiRunFinishedMetadata,
    | "reasoningTokens"
    | "billableInputTokens"
    | "billableOutputTokens"
    | "costUsd"
    | "providerInputCostUsd"
    | "providerOutputCostUsd"
    | "providerCostUsd"
    | "veryfrontInputChargeUsd"
    | "veryfrontOutputChargeUsd"
    | "veryfrontChargeUsd"
    | "veryfrontBilledUsd"
    | "costCredits"
    | "cacheCreationInputTokens"
    | "cacheCreation1hInputTokens"
    | "cacheReadInputTokens"
  >,
): void {
  const value = readFiniteNonNegativeNumber(usage, metadataKey);
  if (value !== undefined) target[metadataKey] = value;
}

function messageFinishUsage(event: AgUiRuntimeStreamEvent): Record<string, unknown> | null {
  if (event.totalUsage && typeof event.totalUsage === "object" && !ArrayIsArray(event.totalUsage)) {
    return event.totalUsage as Record<string, unknown>;
  }
  if (event.usage && typeof event.usage === "object" && !ArrayIsArray(event.usage)) {
    return event.usage as Record<string, unknown>;
  }
  return null;
}

function readMessageFinishUsageMetadata(
  event: AgUiRuntimeStreamEvent,
): AgUiRunFinishedMetadata | null {
  const usage = messageFinishUsage(event);
  if (!usage) return null;

  const metadata: AgUiRunFinishedMetadata = {};
  const inputTokens = readFiniteNonNegativeNumber(usage, "inputTokens") ??
    readFiniteNonNegativeNumber(usage, "promptTokens");
  if (inputTokens !== undefined) metadata.inputTokens = inputTokens;

  const outputTokens = readFiniteNonNegativeNumber(usage, "outputTokens") ??
    readFiniteNonNegativeNumber(usage, "completionTokens");
  if (outputTokens !== undefined) metadata.outputTokens = outputTokens;

  const totalTokens = readFiniteNonNegativeNumber(usage, "totalTokens") ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);
  if (totalTokens !== undefined) metadata.totalTokens = totalTokens;

  const cachedInputTokens = readFiniteNonNegativeNumber(usage, "cachedInputTokens") ??
    readFiniteNonNegativeNumber(usage, "cacheReadInputTokens");
  if (cachedInputTokens !== undefined) metadata.cachedInputTokens = cachedInputTokens;

  copyNumberMetadata(metadata, usage, "cacheCreationInputTokens");
  copyNumberMetadata(metadata, usage, "cacheCreation1hInputTokens");
  copyNumberMetadata(metadata, usage, "cacheReadInputTokens");
  copyNumberMetadata(metadata, usage, "reasoningTokens");
  copyNumberMetadata(metadata, usage, "billableInputTokens");
  copyNumberMetadata(metadata, usage, "billableOutputTokens");
  copyNumberMetadata(metadata, usage, "costUsd");
  copyNumberMetadata(metadata, usage, "providerInputCostUsd");
  copyNumberMetadata(metadata, usage, "providerOutputCostUsd");
  copyNumberMetadata(metadata, usage, "providerCostUsd");
  copyNumberMetadata(metadata, usage, "veryfrontInputChargeUsd");
  copyNumberMetadata(metadata, usage, "veryfrontOutputChargeUsd");
  copyNumberMetadata(metadata, usage, "veryfrontChargeUsd");
  copyNumberMetadata(metadata, usage, "veryfrontBilledUsd");
  copyNumberMetadata(metadata, usage, "costCredits");

  const costSource = usage.costSource;
  if (costSource === "gateway" || costSource === "missing" || costSource === "partial") {
    metadata.costSource = costSource;
  }
  const billingMode = usage.billingMode;
  if (billingMode === "direct" || billingMode === "deferred") {
    metadata.billingMode = billingMode;
  }
  const usageCaptureStatus = usage.usageCaptureStatus;
  if (
    usageCaptureStatus === "complete" ||
    usageCaptureStatus === "partial" ||
    usageCaptureStatus === "missing"
  ) {
    metadata.usageCaptureStatus = usageCaptureStatus;
  }

  return objectKeys(metadata).length > 0 ? metadata : null;
}

type MessageFinishObjectCaptureStatus = "complete" | "partial" | "unsupported";

interface MessageFinishObjectSnapshot {
  value: unknown;
  status: MessageFinishObjectCaptureStatus;
  reasons: string[];
}

interface MessageFinishObjectSnapshotContext {
  preserveArrayTruncationMarkers?: boolean;
  remainingBytes: number;
  remainingNodes: number;
  seen: ReturnType<typeof createPrivateWeakStore<object, true>>;
}

function addCaptureReason(reasons: string[], reason: string): void {
  for (const existing of primordialArrayValues(reasons)) {
    if (existing === reason) return;
  }
  primordialArrayPush(reasons, reason);
}

function getUtf8ByteLength(value: string): number {
  return privateByteLength(encodePrivateText(value));
}

function createNullDataRecord(): Record<string, unknown> {
  return objectCreate(null) as Record<string, unknown>;
}

function defineDataProperty(
  target: Record<string, unknown> | unknown[],
  key: string,
  value: unknown,
): void {
  objectDefineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function consumeMessageFinishSnapshotBudget(
  context: MessageFinishObjectSnapshotContext,
  value: string,
): boolean {
  const bytes = getUtf8ByteLength(value);
  if (bytes > context.remainingBytes) return false;
  context.remainingBytes -= bytes;
  return true;
}

function truncateMessageFinishString(
  context: MessageFinishObjectSnapshotContext,
  value: string,
): { value: string; truncated: boolean } {
  if (
    getUtf8ByteLength(value) <= JSON_VALUE_MAX_STRING_BYTES &&
    consumeMessageFinishSnapshotBudget(context, value)
  ) {
    return { value, truncated: false };
  }

  if (context.remainingBytes <= getUtf8ByteLength(MESSAGE_FINISH_OBJECT_STRING_TRUNCATED_SUFFIX)) {
    return { value: MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET, truncated: true };
  }

  let end = value.length;
  while (end > 0) {
    const candidate = `${
      privateTextSlice(value, 0, end)
    }${MESSAGE_FINISH_OBJECT_STRING_TRUNCATED_SUFFIX}`;
    if (
      getUtf8ByteLength(candidate) <= JSON_VALUE_MAX_STRING_BYTES &&
      consumeMessageFinishSnapshotBudget(context, candidate)
    ) {
      return { value: candidate, truncated: true };
    }
    end = mathMin(end - 1, mathRound(end / 2));
  }

  return { value: MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET, truncated: true };
}

function isSupportedMessageFinishObjectKey(key: string): boolean {
  return getUtf8ByteLength(key) <= MESSAGE_FINISH_OBJECT_MAX_KEY_BYTES;
}

function getMessageFinishMetadataDurableByteLength(value: unknown): number {
  try {
    const durable = buildRuntimeEventRecordedEvent({
      runtime: "veryfront",
      kind: "message_finish_metadata",
      value,
    }).durable;
    const serialized = privateJsonStringify(
      {
        ...durable,
        // AG-UI timing is stamped after native payload construction. Reserve
        // the largest valid JSON representations so a payload accepted here
        // cannot become omitted by durable normalization after stamping.
        elapsedMs: numberMaxValue,
        emittedAt: numberMaxValue,
      },
      null,
      undefined,
      MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
    );
    return typeof serialized === "string"
      ? getUtf8ByteLength(serialized)
      : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isMessageFinishMetadataValueWithinDurableBudget(value: unknown): boolean {
  return getMessageFinishMetadataDurableByteLength(value) <=
    MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES;
}

function createTruncatedMessageFinishObjectObservation(reason: string): Record<string, unknown> {
  return {
    captureStatus: "partial",
    reasons: [reason],
    value: MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET,
  };
}

function createTruncatedMessageFinishScalarObservation(
  field: string,
  reason: string,
): Record<string, unknown> {
  return {
    captureStatus: "partial",
    field,
    reasons: [reason],
  };
}

function hasRemainingEligibleMessageFinishObjectProperty<TInput extends object>(
  input: TInput,
  keys: readonly (string | symbol)[],
  startIndex: number,
): boolean {
  for (let index = startIndex; index < keys.length; index++) {
    const key = keys[index];
    if (typeof key !== "string" || !isSupportedMessageFinishObjectKey(key)) continue;
    const property = objectGetOwnPropertyDescriptor(input, key);
    if (property?.enumerable) return true;
  }
  return false;
}

function hasMessageFinishArrayTruncationMarker(input: unknown[], length: number): boolean {
  if (length !== MESSAGE_FINISH_OBJECT_MAX_ARRAY_ITEMS + 1) return false;
  const property = objectGetOwnPropertyDescriptor(input, length - 1);
  if (!property?.enumerable || !objectHasOwn(property, "value")) return false;
  const value = property.value;
  if (
    typeof value !== "string" || !privateTextStartsWith(value, "[truncated ") ||
    !privateTextEndsWith(value, " items]")
  ) return false;
  const count = privateTextSlice(value, 11, value.length - 7);
  if (count.length === 0 || privateTextStartsWith(count, "0")) return false;
  // Read ASCII decimal digits without the project's mutable string iterator.
  for (let index = 0; index < count.length; index++) {
    const code = privateTextCharCodeAt(count, index);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function createMessageFinishObjectSnapshotContext(): MessageFinishObjectSnapshotContext {
  return {
    remainingBytes: MESSAGE_FINISH_OBJECT_MAX_OUTPUT_BYTES,
    remainingNodes: MESSAGE_FINISH_OBJECT_MAX_NODES,
    seen: createPrivateWeakStore<object, true>(),
  };
}

function snapshotMessageFinishArray(
  input: unknown[],
  context: MessageFinishObjectSnapshotContext,
  depth: number,
  reasons: string[],
): MessageFinishObjectSnapshot {
  const output: unknown[] = [];
  const length = typeof input.length === "number" && numberIsFinite(input.length)
    ? mathMax(0, mathRound(input.length))
    : 0;
  // A runtime snapshot contains up to 100 source items plus its omission
  // marker. Keep that bounded extra entry so another snapshot preserves N.
  const limit = context.preserveArrayTruncationMarkers &&
      hasMessageFinishArrayTruncationMarker(input, length)
    ? length
    : mathMax(0, mathMin(length, MESSAGE_FINISH_OBJECT_MAX_ARRAY_ITEMS));
  for (let index = 0; index < limit; index++) {
    const property = objectGetOwnPropertyDescriptor(
      input,
      reflectApply(numberToString, index, []) as string,
    );
    let item: MessageFinishObjectSnapshot;
    if (!property?.enumerable) {
      item = { value: null, status: "complete", reasons: [] };
    } else if (!objectHasOwn(property, "value")) {
      item = {
        value: MESSAGE_FINISH_OBJECT_UNSUPPORTED_ACCESSOR,
        status: "partial",
        reasons: ["accessor_property"],
      };
    } else {
      item = snapshotMessageFinishObjectValue(property.value, context, depth + 1);
    }
    primordialArrayPush(output, item.value);
    for (const reason of primordialArrayValues(item.reasons)) addCaptureReason(reasons, reason);
    if (item.status === "unsupported") addCaptureReason(reasons, "unsupported_array_item");
  }
  if (length > limit) {
    primordialArrayPush(output, `[truncated ${length - limit} items]`);
    addCaptureReason(reasons, "array_truncated");
  }
  return {
    value: output,
    status: reasons.length > 0 ? "partial" : "complete",
    reasons,
  };
}

function copyMessageFinishRecordProperty(
  input: Record<string, unknown>,
  key: string,
  output: Record<string, unknown>,
  context: MessageFinishObjectSnapshotContext,
  depth: number,
  reasons: string[],
): boolean {
  const property = objectGetOwnPropertyDescriptor(input, key);
  if (!property?.enumerable) return false;
  if (!objectHasOwn(property, "value")) {
    defineDataProperty(output, key, MESSAGE_FINISH_OBJECT_UNSUPPORTED_ACCESSOR);
    addCaptureReason(reasons, "accessor_property");
  } else {
    const item = snapshotMessageFinishObjectValue(property.value, context, depth + 1);
    defineDataProperty(output, key, item.value);
    for (const reason of primordialArrayValues(item.reasons)) addCaptureReason(reasons, reason);
    if (item.status === "unsupported") addCaptureReason(reasons, "unsupported_property");
  }
  return true;
}

function snapshotMessageFinishRecord(
  input: Record<string, unknown>,
  context: MessageFinishObjectSnapshotContext,
  depth: number,
  reasons: string[],
): MessageFinishObjectSnapshot {
  const prototype = objectGetPrototypeOf(input);
  if (prototype !== null && prototype !== objectPrototype) {
    return {
      value: "[unsupported object]",
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  const output = createNullDataRecord();
  const keys = reflectOwnKeys(input);
  let copiedKeys = 0;
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (typeof key !== "string") continue;
    if (!isSupportedMessageFinishObjectKey(key)) {
      addCaptureReason(reasons, "object_key_unsupported");
      continue;
    }
    if (!copyMessageFinishRecordProperty(input, key, output, context, depth, reasons)) continue;
    copiedKeys += 1;
    if (copiedKeys >= MESSAGE_FINISH_OBJECT_MAX_OBJECT_KEYS) {
      if (hasRemainingEligibleMessageFinishObjectProperty(input, keys, keyIndex + 1)) {
        addCaptureReason(reasons, "object_keys_truncated");
      }
      break;
    }
  }
  return {
    value: output,
    status: reasons.length > 0 ? "partial" : "complete",
    reasons,
  };
}

function snapshotMessageFinishString(
  input: string,
  context: MessageFinishObjectSnapshotContext,
  reasons: string[],
): MessageFinishObjectSnapshot {
  const truncated = truncateMessageFinishString(context, input);
  if (truncated.truncated) {
    addCaptureReason(
      reasons,
      truncated.value === MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET
        ? "aggregate_budget_exhausted"
        : "string_truncated",
    );
  }
  return {
    value: truncated.value,
    status: truncated.truncated ? "partial" : "complete",
    reasons,
  };
}

function snapshotMessageFinishObjectValue(
  input: unknown,
  context: MessageFinishObjectSnapshotContext = createMessageFinishObjectSnapshotContext(),
  depth = 0,
): MessageFinishObjectSnapshot {
  const reasons: string[] = [];
  context.remainingNodes -= 1;
  if (context.remainingNodes < 0) {
    return {
      value: MESSAGE_FINISH_OBJECT_TRUNCATED_BUDGET,
      status: "partial",
      reasons: ["aggregate_budget_exhausted"],
    };
  }
  if (input === null || typeof input === "boolean") {
    return { value: input, status: "complete", reasons };
  }
  if (typeof input === "string") return snapshotMessageFinishString(input, context, reasons);
  if (typeof input === "number") {
    return numberIsFinite(input)
      ? { value: input, status: "complete", reasons }
      : { value: "[unsupported number]", status: "unsupported", reasons: ["unsupported_number"] };
  }
  if (typeof input !== "object") {
    return {
      value: `[unsupported ${typeof input}]`,
      status: "unsupported",
      reasons: [`unsupported_${typeof input}`],
    };
  }
  if (context.seen.get(input) === true) {
    return { value: "[circular]", status: "partial", reasons: ["circular"] };
  }
  if (depth >= MESSAGE_FINISH_OBJECT_MAX_DEPTH) {
    return { value: "[truncated nested data]", status: "partial", reasons: ["max_depth"] };
  }

  context.seen.set(input, true);
  try {
    if (ArrayIsArray(input)) return snapshotMessageFinishArray(input, context, depth, reasons);

    return snapshotMessageFinishRecord(input as Record<string, unknown>, context, depth, reasons);
  } finally {
    context.seen.set(input, undefined as never);
  }
}

function readMessageFinishObjectObservation(input: unknown): MessageFinishObjectSnapshot | null {
  if (input === null || typeof input !== "object") return null;
  try {
    const prototype = objectGetPrototypeOf(input);
    if (prototype !== null && prototype !== objectPrototype) return null;
    if (reflectOwnKeys(input).length !== 3) return null;
    const status = objectGetOwnPropertyDescriptor(input, "captureStatus");
    const reasons = objectGetOwnPropertyDescriptor(input, "reasons");
    const value = objectGetOwnPropertyDescriptor(input, "value");
    if (
      !status?.enumerable || !objectHasOwn(status, "value") ||
      (status.value !== "partial" && status.value !== "unsupported") ||
      !reasons?.enumerable || !objectHasOwn(reasons, "value") || !ArrayIsArray(reasons.value) ||
      !value?.enumerable || !objectHasOwn(value, "value")
    ) return null;
    const length = objectGetOwnPropertyDescriptor(reasons.value, "length")?.value;
    if (!numberIsInteger(length) || length < 1 || length > MESSAGE_FINISH_OBJECT_MAX_ARRAY_ITEMS) {
      return null;
    }
    const copiedReasons: string[] = [];
    for (let index = 0; index < length; index++) {
      const reason = objectGetOwnPropertyDescriptor(reasons.value, index);
      if (
        !reason?.enumerable || !objectHasOwn(reason, "value") || typeof reason.value !== "string" ||
        reason.value.length > 128
      ) return null;
      // Authored JSON can have this same shape; preserve its fields verbatim.
      primordialArrayPush(copiedReasons, reason.value);
    }
    return { status: status.value, reasons: copiedReasons, value: value.value };
  } catch {
    // Reflection failure cannot establish a capture envelope. The ordinary
    // snapshot path will record an unsupported-object marker if it also fails.
    return null;
  }
}

/** @internal Snapshot a structured agent result for durable run output. */
export function createMessageFinishObjectObservation(
  object: unknown,
  maxOutputBytes = MESSAGE_FINISH_OBJECT_MAX_OUTPUT_BYTES,
  encoding: "value" | "snapshot" = "value",
): unknown {
  const existing = encoding === "snapshot" ? readMessageFinishObjectObservation(object) : null;
  let snapshot: MessageFinishObjectSnapshot;
  try {
    snapshot = snapshotMessageFinishObjectValue(existing ? existing.value : object, {
      preserveArrayTruncationMarkers: existing !== null,
      remainingBytes: maxOutputBytes,
      remainingNodes: MESSAGE_FINISH_OBJECT_MAX_NODES,
      seen: createPrivateWeakStore<object, true>(),
    });
  } catch {
    snapshot = {
      value: "[unsupported object]",
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  if (existing) {
    for (const reason of primordialArrayValues(snapshot.reasons)) {
      addCaptureReason(existing.reasons, reason);
    }
    return {
      captureStatus: snapshot.status === "complete" ? existing.status : "partial",
      reasons: existing.reasons,
      value: snapshot.value,
    };
  }
  if (snapshot.status === "complete") return snapshot.value;
  return {
    captureStatus: snapshot.status,
    reasons: snapshot.reasons,
    value: snapshot.value,
  };
}

function createMessageFinishObjectObservationWithinDurableBudget(
  baseValue: Record<string, unknown>,
  object: unknown,
  encoding: "value" | "snapshot" = "value",
): unknown {
  const placeholder = createTruncatedMessageFinishObjectObservation("serialized_budget_exhausted");
  let best: unknown = placeholder;

  let low = 0;
  let high = mathMin(
    MESSAGE_FINISH_OBJECT_MAX_OUTPUT_BYTES,
    MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
  );
  while (low <= high) {
    const mid = mathRound((low + high) / 2);
    const candidate = createMessageFinishObjectObservation(object, mid, encoding);
    if (isMessageFinishMetadataValueWithinDurableBudget({ ...baseValue, object: candidate })) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

function fitMessageFinishMetadataWithinDurableBudget(
  value: Record<string, unknown>,
  object: unknown,
  encoding: "value" | "snapshot",
): void {
  if (isMessageFinishMetadataValueWithinDurableBudget(value)) return;
  const hasObject = objectHasOwn(value, "object");
  const objectSnapshot = hasObject ? value.object : undefined;
  const { object: _object, ...baseValue } = value;
  const truncateFinishReason = () => {
    const reason = createTruncatedMessageFinishScalarObservation(
      "finishReason",
      "serialized_budget_exhausted",
    );
    baseValue.finishReason = reason;
    value.finishReason = reason;
  };
  const budgetObject = () => {
    value.object = objectSnapshot;
    if (!isMessageFinishMetadataValueWithinDurableBudget(value)) {
      value.object = createMessageFinishObjectObservationWithinDurableBudget(
        baseValue,
        object,
        encoding,
      );
    }
  };
  // Avoid searching against metadata that cannot fit even without output.
  if (
    typeof baseValue.finishReason === "string" &&
    !isMessageFinishMetadataValueWithinDurableBudget(baseValue)
  ) truncateFinishReason();
  if (hasObject) budgetObject();
  if (
    !isMessageFinishMetadataValueWithinDurableBudget(value) &&
    typeof baseValue.finishReason === "string"
  ) {
    truncateFinishReason();
    // Reconsider the original output after metadata releases its byte budget.
    if (hasObject) budgetObject();
  }
  if (!isMessageFinishMetadataValueWithinDurableBudget(value)) {
    value.object = createTruncatedMessageFinishObjectObservation("serialized_budget_exhausted");
  }
}

function observeFinishReason(
  value: Record<string, unknown>,
  event: AgUiRuntimeStreamEvent,
): string | null {
  let finishReasonMetadata: string | null = null;
  if (typeof event.finishReason === "string" && event.finishReason.length > 0) {
    const snapshot = snapshotMessageFinishObjectValue(event.finishReason);
    if (
      snapshot.status === "complete" &&
      typeof snapshot.value === "string"
    ) {
      finishReasonMetadata = snapshot.value;
      value.finishReason = snapshot.value;
    } else {
      value.finishReason = createTruncatedMessageFinishScalarObservation(
        "finishReason",
        snapshot.reasons[0] ?? "serialized_budget_exhausted",
      );
    }
  }
  return finishReasonMetadata;
}

function createMessageFinishMetadataEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const value: Record<string, unknown> = {};
  const finishReasonMetadata = observeFinishReason(value, event);

  const usageMetadata = readMessageFinishUsageMetadata(event);
  if (usageMetadata) {
    objectAssign(state.metadata, usageMetadata);
    value.totalUsage = usageMetadata;
  }

  const structured = readStructuredAgentOutput(event);
  const hasStructuredOutput = structured !== undefined;
  const object = structured?.data;
  const encoding = hasStructuredOutput && objectHasOwn(event, "objectEncoding") &&
      event.objectEncoding === "snapshot"
    ? "snapshot"
    : "value";
  const objectSnapshot = hasStructuredOutput
    ? createMessageFinishObjectObservation(object, undefined, encoding)
    : undefined;
  if (hasStructuredOutput) value.object = objectSnapshot;

  fitMessageFinishMetadataWithinDurableBudget(value, object, encoding);

  if (
    finishReasonMetadata !== null &&
    value.finishReason === finishReasonMetadata
  ) {
    state.metadata.finishReason = finishReasonMetadata;
  }
  if (objectHasOwn(value, "object")) state.finishObject = { value: value.object };

  if (objectKeys(value).length === 0) return [];
  return [
    buildRuntimeEventRecordedEvent({
      runtime: "veryfront",
      kind: "message_finish_metadata",
      value,
    }).live,
  ];
}

function copyFinalizeCacheMetadata(
  metadata: AgUiRunFinishedMetadata,
  responseMetadata: Record<string, unknown>,
): void {
  if (typeof metadata.cachedInputTokens === "number") {
    responseMetadata.cachedInputTokens = metadata.cachedInputTokens;
  }
  if (typeof metadata.cacheCreationInputTokens === "number") {
    responseMetadata.cacheCreationInputTokens = metadata.cacheCreationInputTokens;
  }
  if (typeof metadata.cacheCreation1hInputTokens === "number") {
    responseMetadata.cacheCreation1hInputTokens = metadata.cacheCreation1hInputTokens;
  }
  if (typeof metadata.cacheReadInputTokens === "number") {
    responseMetadata.cacheReadInputTokens = metadata.cacheReadInputTokens;
  }
  if (typeof metadata.reasoningTokens === "number") {
    responseMetadata.reasoningTokens = metadata.reasoningTokens;
  }
}

function copyFinalizeBillingMetadata(
  metadata: AgUiRunFinishedMetadata,
  responseMetadata: Record<string, unknown>,
): void {
  if (typeof metadata.billableInputTokens === "number") {
    responseMetadata.billableInputTokens = metadata.billableInputTokens;
  }
  if (typeof metadata.billableOutputTokens === "number") {
    responseMetadata.billableOutputTokens = metadata.billableOutputTokens;
  }
  if (typeof metadata.costUsd === "number") {
    responseMetadata.costUsd = metadata.costUsd;
  }
  if (typeof metadata.providerCostUsd === "number") {
    responseMetadata.providerCostUsd = metadata.providerCostUsd;
  }
  if (typeof metadata.providerInputCostUsd === "number") {
    responseMetadata.providerInputCostUsd = metadata.providerInputCostUsd;
  }
  if (typeof metadata.providerOutputCostUsd === "number") {
    responseMetadata.providerOutputCostUsd = metadata.providerOutputCostUsd;
  }
  if (typeof metadata.veryfrontChargeUsd === "number") {
    responseMetadata.veryfrontChargeUsd = metadata.veryfrontChargeUsd;
  }
  if (typeof metadata.veryfrontInputChargeUsd === "number") {
    responseMetadata.veryfrontInputChargeUsd = metadata.veryfrontInputChargeUsd;
  }
  if (typeof metadata.veryfrontOutputChargeUsd === "number") {
    responseMetadata.veryfrontOutputChargeUsd = metadata.veryfrontOutputChargeUsd;
  }
  if (typeof metadata.veryfrontBilledUsd === "number") {
    responseMetadata.veryfrontBilledUsd = metadata.veryfrontBilledUsd;
  }
  if (typeof metadata.costCredits === "number") {
    responseMetadata.costCredits = metadata.costCredits;
  }
}

function finalizeCacheUsage(metadata: AgUiRunFinishedMetadata) {
  return {
    ...(typeof metadata.cachedInputTokens === "number"
      ? { cachedInputTokens: metadata.cachedInputTokens }
      : {}),
    ...(typeof metadata.cacheCreationInputTokens === "number"
      ? { cacheCreationInputTokens: metadata.cacheCreationInputTokens }
      : {}),
    ...(typeof metadata.cacheCreation1hInputTokens === "number"
      ? { cacheCreation1hInputTokens: metadata.cacheCreation1hInputTokens }
      : {}),
    ...(typeof metadata.cacheReadInputTokens === "number"
      ? { cacheReadInputTokens: metadata.cacheReadInputTokens }
      : {}),
    ...(typeof metadata.reasoningTokens === "number"
      ? { reasoningTokens: metadata.reasoningTokens }
      : {}),
  };
}

function finalizeBillingUsage(metadata: AgUiRunFinishedMetadata) {
  return {
    ...(typeof metadata.billableInputTokens === "number"
      ? { billableInputTokens: metadata.billableInputTokens }
      : {}),
    ...(typeof metadata.billableOutputTokens === "number"
      ? { billableOutputTokens: metadata.billableOutputTokens }
      : {}),
    ...(typeof metadata.costUsd === "number" ? { costUsd: metadata.costUsd } : {}),
    ...(typeof metadata.providerInputCostUsd === "number"
      ? { providerInputCostUsd: metadata.providerInputCostUsd }
      : {}),
    ...(typeof metadata.providerOutputCostUsd === "number"
      ? { providerOutputCostUsd: metadata.providerOutputCostUsd }
      : {}),
    ...(typeof metadata.providerCostUsd === "number"
      ? { providerCostUsd: metadata.providerCostUsd }
      : {}),
    ...(typeof metadata.veryfrontInputChargeUsd === "number"
      ? { veryfrontInputChargeUsd: metadata.veryfrontInputChargeUsd }
      : {}),
    ...(typeof metadata.veryfrontOutputChargeUsd === "number"
      ? { veryfrontOutputChargeUsd: metadata.veryfrontOutputChargeUsd }
      : {}),
    ...(typeof metadata.veryfrontChargeUsd === "number"
      ? { veryfrontChargeUsd: metadata.veryfrontChargeUsd }
      : {}),
    ...(typeof metadata.veryfrontBilledUsd === "number"
      ? { veryfrontBilledUsd: metadata.veryfrontBilledUsd }
      : {}),
    ...(typeof metadata.costCredits === "number" ? { costCredits: metadata.costCredits } : {}),
  };
}

function buildFinalizeUsage(metadata: AgUiRunFinishedMetadata): AgentResponse["usage"] {
  return typeof metadata.inputTokens === "number" ||
      typeof metadata.outputTokens === "number" ||
      typeof metadata.totalTokens === "number"
    ? {
      promptTokens: metadata.inputTokens ?? 0,
      completionTokens: metadata.outputTokens ?? 0,
      totalTokens: metadata.totalTokens ??
        ((metadata.inputTokens ?? 0) + (metadata.outputTokens ?? 0)),
      ...finalizeCacheUsage(metadata),
      ...finalizeBillingUsage(metadata),
      ...(metadata.costSource ? { costSource: metadata.costSource } : {}),
      ...(metadata.billingMode ? { billingMode: metadata.billingMode } : {}),
      ...(metadata.usageCaptureStatus ? { usageCaptureStatus: metadata.usageCaptureStatus } : {}),
    }
    : undefined;
}

/** Response payload for build AG-UI finalize. */
export function buildAgUiFinalizeResponse(
  metadata: AgUiRunFinishedMetadata,
): AgentResponse | null {
  const responseMetadata: Record<string, unknown> = {};
  if (typeof metadata.finishReason === "string" && metadata.finishReason.length > 0) {
    responseMetadata.finishReason = metadata.finishReason;
  }
  copyFinalizeCacheMetadata(metadata, responseMetadata);
  copyFinalizeBillingMetadata(metadata, responseMetadata);
  if (metadata.costSource) {
    responseMetadata.costSource = metadata.costSource;
  }
  if (metadata.billingMode) {
    responseMetadata.billingMode = metadata.billingMode;
  }
  if (metadata.usageCaptureStatus) {
    responseMetadata.usageCaptureStatus = metadata.usageCaptureStatus;
  }

  const usage = buildFinalizeUsage(metadata);

  if (!usage && objectKeys(responseMetadata).length === 0) {
    return null;
  }

  return {
    text: "",
    messages: [],
    toolCalls: [],
    status: "completed",
    ...(usage ? { usage } : {}),
    ...(objectKeys(responseMetadata).length > 0 ? { metadata: responseMetadata } : {}),
  };
}

/**
 * Emit the `ToolCallEnd` for a call whose input never reached a terminal
 * input event. Returns nothing when the call was already closed, so a normal
 * tool failure does not produce a second end.
 */
function closeOpenToolInput(
  state: AgUiEncoderState,
  toolCallId: unknown,
): AgUiEncodedEvent[] {
  if (typeof toolCallId !== "string" || toolCallId.length === 0) return [];
  if (state.openToolCallIds?.delete(toolCallId) !== true) return [];
  state.streamedToolInputIds.delete(toolCallId);
  return [{ event: "ToolCallEnd", payload: { toolCallId } }];
}

function completeToolInput(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
  const events: AgUiEncodedEvent[] = [];

  if (toolCallId.length > 0 && !state.streamedToolInputIds.has(toolCallId)) {
    appendEncodedEvents(events, [{
      event: "ToolCallArgs",
      payload: {
        toolCallId,
        delta: serializeToolInput("input" in event ? event.input : {}),
      },
    }]);
  }

  if (toolCallId.length > 0) {
    state.streamedToolInputIds.delete(toolCallId);
    state.openToolCallIds?.delete(toolCallId);
  }

  appendEncodedEvents(events, [{
    event: "ToolCallEnd",
    payload: { toolCallId: event.toolCallId },
  }]);

  return events;
}

/**
 * Tool results carry the canonical `content` field. The value is passed through
 * unchanged, which is exactly what the API stores for a legacy `result` field.
 * `isError` is always explicit: the API never defaults a missing flag to false,
 * so an unflagged success would be served with `isError` unrecoverable. The API
 * never overrules an explicit flag either, so callers judge error-shaped output.
 */
function createToolResultEvent(
  toolCallId: unknown,
  content: unknown,
  isError = false,
): AgUiEncodedEvent {
  return {
    event: "ToolCallResult",
    payload: {
      toolCallId,
      content,
      isError,
    },
  };
}

function createCustomDataEvent(
  name: string,
  value: unknown,
): AgUiEncodedEvent {
  return {
    event: "Custom",
    payload: { name, value },
  };
}

function createStepEvent(
  state: AgUiEncoderState,
  type: "StepStarted" | "StepFinished",
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent {
  return {
    event: type,
    payload: {
      ...(type === "StepStarted" ? nextStep(state, event) : finishStep(state)),
    },
  };
}

function createReasoningEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
  type: "ReasoningMessageStart" | "ReasoningMessageContent" | "ReasoningMessageEnd",
): AgUiEncodedEvent {
  const messageId = getReasoningMessageId(
    state,
    type === "ReasoningMessageStart" ? "open" : "continue",
  );
  const contentId = type === "ReasoningMessageStart"
    ? getReasoningContentId(event)
    : state.activeReasoningContentId ?? null;
  if (type === "ReasoningMessageStart") {
    state.activeReasoningContentId = contentId;
  }

  const payload = { messageId, ...(contentId ? { contentId } : {}) };
  if (type === "ReasoningMessageStart") {
    return { event: type, payload: { ...payload, role: "reasoning" } };
  }
  if (type === "ReasoningMessageContent") {
    return {
      event: type,
      payload: { ...payload, delta: typeof event.delta === "string" ? event.delta : "" },
    };
  }
  return { event: type, payload };
}

function createTextEvent(
  messageId: string,
  type: "TextMessageStart" | "TextMessageContent" | "TextMessageEnd",
  delta: string,
  contentId: string,
): AgUiEncodedEvent {
  const payload = { messageId, contentId };
  if (type === "TextMessageStart") {
    return { event: type, payload: { ...payload, role: "assistant" } };
  }
  if (type === "TextMessageContent") {
    return { event: type, payload: { ...payload, delta } };
  }
  return { event: type, payload };
}

function closeOpenTextEvent(state: AgUiEncoderState): AgUiEncodedEvent[] {
  if (!state.textOpen) {
    return [];
  }

  state.textOpen = false;
  const event = createTextEvent(
    getMessageId(state, { type: "text-end" }),
    "TextMessageEnd",
    "",
    state.activeTextContentId ?? `text:${state.textContentIndex++}`,
  );
  state.activeTextContentId = null;
  return [event];
}

function closeOpenReasoningEvent(state: AgUiEncoderState): AgUiEncodedEvent[] {
  if (state.reasoningMessageId === null) {
    return [];
  }

  const messageId = state.reasoningMessageId;
  const contentId = state.activeReasoningContentId ?? null;
  state.reasoningMessageId = null;
  state.activeReasoningContentId = null;
  return [{
    event: "ReasoningMessageEnd",
    payload: { messageId, ...(contentId ? { contentId } : {}) },
  }];
}

/** Map runtime stream event to AG-UI events. */
export function mapRuntimeStreamEventToAgUiEvents(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  return stampAgUiEventTiming(
    state,
    mapRuntimeStreamEventToAgUiEventsUnstamped(state, event),
  );
}

/**
 * The transport timing fields `stampAgUiEventTiming` writes onto a live
 * event's own flat payload. Exported only so a reader that reconstructs a
 * native frame's whole payload as legacy data -- e.g. the chat client's
 * `stripAgUiTimingStamps` in `ag-ui.ts` -- can assert its strip list still
 * covers every stamped field, instead of a third stamped field silently
 * leaking into legacy `data` the way `elapsedMs`/`emittedAt` already did
 * once on the durable-record read path (fixed in `legacy-run-read-adapter.ts`,
 * commit 3ee902fb12) before this export existed to catch it in a test.
 * `stampAgUiEventTiming` below keeps its own literals; this export adds no
 * dependency to the runtime stamping path.
 */
export const AG_UI_EVENT_TIMING_STAMP_FIELDS = ["elapsedMs", "emittedAt"] as const;

/**
 * The two frames that end a run. These, and only these, also carry AG-UI's
 * protocol-level `timestamp` in epoch milliseconds, because when the run
 * finished is the one reading a consumer cannot reconstruct: the platform
 * records a run's runtime completion from that field (falling back to
 * `emittedAt`, then to its own receive time), so without it the stream backlog
 * between the runtime's terminal frame and the executor reading it is counted
 * as runtime time. Every other frame keeps `elapsedMs`/`emittedAt` alone rather
 * than paying a third stamp on every text delta.
 */
export const AG_UI_TERMINAL_EVENT_NAMES = ["RunFinished", "RunError"] as const;

/** Return whether this event name is one of the frames that ends a run. */
export function isAgUiTerminalEventName(event: string): boolean {
  return primordialArrayIndexOf<string>(AG_UI_TERMINAL_EVENT_NAMES, event) !== -1;
}

export function stampAgUiEventTiming(
  state: AgUiEncoderState,
  events: AgUiEncodedEvent[],
): AgUiEncodedEvent[] {
  if (events.length === 0) {
    return events;
  }

  // `elapsedMs` is anchored to this encoder's construction, so reading it
  // correctly requires knowing which encoder produced it. `emittedAt` carries
  // no anchor and means the same thing everywhere, which is what makes it the
  // durable one: it supports durations between any two events, lines up with
  // wall-clock traces and logs, and turns ingest lag into `created_at -
  // emittedAt`. Both are stamped because wall clocks can step backwards and
  // the monotonic reading cannot.
  let needsTerminalTimestamp = false;
  for (const { event, payload } of primordialArrayValues(events)) {
    if (objectHasOwn(payload, "elapsedMs")) assertValidElapsedMs(payload.elapsedMs);
    if (objectHasOwn(payload, "emittedAt")) assertValidEmittedAt(payload.emittedAt);
    if (!isAgUiTerminalEventName(event)) continue;
    if (objectHasOwn(payload, "timestamp")) {
      assertValidEventTimestamp(payload.timestamp);
    } else if (objectHasOwn(payload, "emittedAt")) {
      needsTerminalTimestamp = true;
    }
  }

  const needsElapsedMs =
    primordialArrayFilter(events, ({ payload }) => !objectHasOwn(payload, "elapsedMs")).length > 0;
  const needsEmittedAt =
    primordialArrayFilter(events, ({ payload }) => !objectHasOwn(payload, "emittedAt")).length > 0;
  const elapsedMs = needsElapsedMs && state.nowMs && state.startedMs !== undefined
    ? mathMax(0, mathRound(state.nowMs() - state.startedMs))
    : undefined;
  const emittedAt = needsEmittedAt && state.epochMs ? mathRound(state.epochMs()) : undefined;
  if (elapsedMs !== undefined) assertValidElapsedMs(elapsedMs);
  if (emittedAt !== undefined) assertValidEmittedAt(emittedAt);
  if (elapsedMs === undefined && emittedAt === undefined && !needsTerminalTimestamp) {
    return events;
  }

  return primordialArrayMap(events, (entry) => {
    const payload = { ...entry.payload };
    if (elapsedMs !== undefined && !objectHasOwn(payload, "elapsedMs")) {
      payload.elapsedMs = elapsedMs;
    }
    if (emittedAt !== undefined && !objectHasOwn(payload, "emittedAt")) {
      payload.emittedAt = emittedAt;
    }
    // Forwarded frames may already carry their original emit time. Use that
    // frame's clock reading even when newer events share this batch.
    if (
      isAgUiTerminalEventName(entry.event) && !objectHasOwn(payload, "timestamp") &&
      objectHasOwn(payload, "emittedAt")
    ) {
      payload.timestamp = payload.emittedAt;
    }
    return { ...entry, payload };
  });
}

function assertValidElapsedMs(value: unknown): asserts value is number {
  if (typeof value !== "number" || !numberIsFinite(value) || value < 0) {
    throw new TypeError("elapsedMs must be a finite non-negative number");
  }
}

function assertValidEmittedAt(value: unknown): asserts value is number {
  if (typeof value !== "number" || !numberIsInteger(value) || value < 0) {
    throw new TypeError("emittedAt must be a non-negative integer");
  }
}

function assertValidEventTimestamp(value: unknown): asserts value is number {
  if (typeof value !== "number" || !numberIsInteger(value) || value < 0) {
    throw new TypeError("timestamp must be a non-negative integer");
  }
}

function mapFileEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  state.sawVisibleOutput = true;
  const native = buildNativeRunEventFrame({
    name: event.type,
    value: event,
    parentMessageId: state.messageId,
  });
  return [native ? native.live : createCustomDataEvent(event.type, event)];
}

function mapTextStartEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const events = closeOpenReasoningEvent(state);
  if (state.textOpen) {
    if (isActiveTextIdentity(state, event)) return events;
    appendEncodedEvents(events, closeOpenTextEvent(state));
  }
  const { messageId, contentId } = getTextMessageIdentity(state, event);
  state.textOpen = true;
  state.activeTextContentId = contentId;
  state.sawVisibleOutput = true;
  appendEncodedEvents(events, [createTextEvent(messageId, "TextMessageStart", "", contentId)]);
  return events;
}

function mapTextDeltaEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const events = closeOpenReasoningEvent(state);
  if (state.textOpen && !isActiveTextIdentity(state, event)) {
    appendEncodedEvents(events, closeOpenTextEvent(state));
  }
  const { messageId, contentId } = getTextMessageIdentity(state, event);
  state.sawVisibleOutput = true;
  if (!state.textOpen) {
    state.textOpen = true;
    state.activeTextContentId = contentId;
    appendEncodedEvents(events, [
      createTextEvent(messageId, "TextMessageStart", "", contentId),
      createTextEvent(
        messageId,
        "TextMessageContent",
        typeof event.delta === "string" ? event.delta : "",
        contentId,
      ),
    ]);
    return events;
  }

  appendEncodedEvents(events, [createTextEvent(
    messageId,
    "TextMessageContent",
    typeof event.delta === "string" ? event.delta : "",
    state.activeTextContentId ?? contentId,
  )]);
  return events;
}

function mapTextEndEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  if (!state.textOpen) return [];
  const { messageId, contentId } = getTextMessageIdentity(state, event);
  state.textOpen = false;
  const resolvedContentId = state.activeTextContentId ?? contentId;
  state.activeTextContentId = null;
  return [createTextEvent(messageId, "TextMessageEnd", "", resolvedContentId)];
}

function mapReasoningStartEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const events = closeOpenTextEvent(state);
  appendEncodedEvents(events, closeOpenReasoningEvent(state));
  state.sawVisibleOutput = true;
  appendEncodedEvents(events, [createReasoningEvent(state, event, "ReasoningMessageStart")]);
  return events;
}

function mapReasoningDeltaEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const events = closeOpenTextEvent(state);
  state.sawVisibleOutput = true;
  if (state.reasoningMessageId === null) {
    appendEncodedEvents(events, [createReasoningEvent(state, event, "ReasoningMessageStart")]);
  }
  appendEncodedEvents(events, [createReasoningEvent(state, event, "ReasoningMessageContent")]);
  return events;
}

function mapToolInputStartEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  const events = combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
  ]);
  state.sawVisibleOutput = true;
  if (typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
    state.openToolCallIds ??= createPrivateSet<string>();
    state.openToolCallIds.add(event.toolCallId);
  }
  // The declared labels only exist server-side, so an AG-UI client that is not
  // given them here has no second place to look and falls back to the inferred
  // verb table for every call.
  const display = normalizeToolDisplay(event.display);
  appendEncodedEvents(events, [{
    event: "ToolCallStart",
    payload: {
      toolCallId: event.toolCallId,
      toolCallName: event.toolName,
      ...(display ? { display } : {}),
      ...(state.messageId ? { parentMessageId: state.messageId } : {}),
    },
  }]);
  return events;
}

function mapToolInputAvailableEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  state.sawVisibleOutput = true;
  return combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
    completeToolInput(state, event),
  ]);
}

function mapToolInputErrorEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  state.sawVisibleOutput = true;
  const events = combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
    completeToolInput(state, event),
  ]);
  appendEncodedEvents(events, [{
    event: "ToolCallResult",
    payload: {
      toolCallId: event.toolCallId,
      content: {
        error: typeof event.errorText === "string" ? event.errorText : "Tool input failed",
      },
      isError: true,
    },
  }]);
  return events;
}

function mapToolInputDeltaEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  state.sawVisibleOutput = true;
  if (typeof event.toolCallId === "string") {
    state.streamedToolInputIds.add(event.toolCallId);
  }
  return combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
    [
      {
        event: "ToolCallArgs",
        payload: {
          toolCallId: event.toolCallId,
          delta: typeof event.inputTextDelta === "string" ? event.inputTextDelta : "",
        },
      },
    ],
  ]);
}

function mapToolOutputAvailableEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  if (event.preliminary === true) return [];
  state.sawVisibleOutput = true;
  return combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
    [
      createToolResultEvent(
        event.toolCallId,
        event.output,
        // Producers send a provider result they judge failed as tool-output-error,
        // so only forwarded results without the marker are judged by content.
        event.providerExecuted !== true && isToolResultErrorOutput(event.output),
      ),
    ],
  ]);
}

/** Read a runtime error event's credit limit kind, as a fresh object. */
function readRuntimeStreamEventCreditLimit(
  event: AgUiRuntimeStreamEvent,
): { limit?: CreditLimit } {
  const limit = event.limit;
  if (typeof limit !== "object" || limit === null) return {};
  const kind = (limit as { kind?: unknown }).kind;
  return isCreditLimitKind(kind) ? { limit: { kind } } : {};
}

function mapErrorEvent(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  state.sawTerminalError = true;
  return combineEncodedEvents([
    closeOpenTextEvent(state),
    closeOpenReasoningEvent(state),
    [
      {
        event: "RunError",
        payload: {
          ...(typeof event.code === "string" && event.code.length > 0 ? { code: event.code } : {}),
          message: typeof event.error === "string" ? event.error : "Agent run failed",
          // An INSUFFICIENT_CREDITS error names which credit limit refused the
          // request. Only the kind is copied, and only when it is one of the
          // three registered values, so nothing else on a provider-controlled
          // `limit` reaches the durable RunError.
          ...readRuntimeStreamEventCreditLimit(event),
        },
      },
    ],
  ]);
}

function mapRuntimeStreamEventToAgUiEventsUnstamped(
  state: AgUiEncoderState,
  event: AgUiRuntimeStreamEvent,
): AgUiEncodedEvent[] {
  if (event.type === "data-veryfront.manual_pause") {
    state.manuallyPaused = true;
    return [];
  }
  if (privateTextStartsWith(event.type, "data-")) {
    const name = privateTextSlice(event.type, "data-".length);
    if (name.length === 0) {
      return [];
    }

    if (name !== "veryfront.runtime_context" && name !== DELEGATED_APPROVAL_PARK_DATA_EVENT_NAME) {
      state.sawVisibleOutput = true;
    }
    const value = "data" in event ? event.data : null;
    const native = buildNativeRunEventFrame({
      name,
      value,
      parentMessageId: state.messageId,
    });
    return [native ? native.live : createCustomDataEvent(name, value)];
  }

  switch (event.type) {
    case "source-document":
    case "source-url":
    case "file":
      return mapFileEvent(state, event);

    case "message-start":
      getMessageId(state, event);
      return [];

    case "message-finish":
    case "finish":
      return createMessageFinishMetadataEvent(state, event);

    case "text-start":
      return mapTextStartEvent(state, event);

    case "text-delta":
      return mapTextDeltaEvent(state, event);

    case "text-end":
      return mapTextEndEvent(state, event);

    case "reasoning-start":
      return mapReasoningStartEvent(state, event);

    case "reasoning-delta":
      return mapReasoningDeltaEvent(state, event);

    case "reasoning-end":
      // An end with no span open has nothing to close. Emitting one anyway
      // would send a ReasoningMessageEnd with no matching start and burn a
      // span ordinal, shifting every later span's id.
      return closeOpenReasoningEvent(state);

    case "tool-input-start":
      return mapToolInputStartEvent(state, event);

    case "tool-input-delta":
      return mapToolInputDeltaEvent(state, event);

    case "tool-input-available":
      return mapToolInputAvailableEvent(state, event);

    case "tool-input-error":
      return mapToolInputErrorEvent(state, event);

    case "tool-output-available":
      return mapToolOutputAvailableEvent(state, event);

    case "tool-output-error":
      state.sawVisibleOutput = true;
      return combineEncodedEvents([
        closeOpenTextEvent(state),
        closeOpenReasoningEvent(state),
        // A truncated local tool call terminalizes as `tool-input-start`
        // (plus any partial deltas) and then straight to this event, so the
        // input is still open. `tool-input-available` and `tool-input-error`
        // close it via `completeToolInput`; this branch has to close it too,
        // or the client is left with ToolCallStart and ToolCallResult and no
        // ToolCallEnd. No synthetic args are emitted: the model never
        // committed any, and inventing `{}` would claim it did.
        closeOpenToolInput(state, event.toolCallId),
        [
          createToolResultEvent(event.toolCallId, { error: event.errorText }, true),
        ],
      ]);

    case "tool-output-denied":
      state.sawVisibleOutput = true;
      return combineEncodedEvents([
        closeOpenTextEvent(state),
        closeOpenReasoningEvent(state),
        [
          createToolResultEvent(event.toolCallId, { error: "Tool output denied" }, true),
        ],
      ]);

    case "step-start":
    case "start-step":
      return combineEncodedEvents([
        closeOpenTextEvent(state),
        closeOpenReasoningEvent(state),
        [
          createStepEvent(state, "StepStarted", event),
        ],
      ]);

    case "step-end":
    case "finish-step":
      return combineEncodedEvents([
        closeOpenTextEvent(state),
        closeOpenReasoningEvent(state),
        [
          createStepEvent(state, "StepFinished", event),
        ],
      ]);

    case "data":
      applyDataMetadata(state, event);
      return [];

    case "error":
      return mapErrorEvent(state, event);

    default:
      // The `data-` guard at the top of this function already returns for
      // any event.type starting with "data-", so that case can never reach
      // here -- this was a second, unreachable copy of the native routing.
      return [];
  }
}

/** Finalize AG-UI events helper. */
export function finalizeAgUiEvents(
  state: AgUiEncoderState,
  response: AgentResponse | null,
): AgUiEncodedEvent[] {
  return stampAgUiEventTiming(state, finalizeAgUiEventsUnstamped(state, response));
}

function finalizeAgUiEventsUnstamped(
  state: AgUiEncoderState,
  response: AgentResponse | null,
): AgUiEncodedEvent[] {
  applyResponseMetadata(state, response);

  if (state.sawTerminalError || state.manuallyPaused) {
    return [];
  }

  const structured = response ? readStructuredAgentOutput(response) : undefined;

  // A run stopped by its step budget while the model still asked for tools has
  // no final answer. Unless it parsed a structured result, that is a failure.
  const stoppedAtStepBudget = state.metadata.finishReason === RUN_STEP_BUDGET_FINISH_REASON ||
    response?.metadata?.[MAX_STEPS_REACHED_METADATA_KEY] === true;
  if (stoppedAtStepBudget && state.finishObject === undefined && !structured) {
    state.sawTerminalError = true;
    return [{
      event: "RunError",
      payload: {
        code: MAX_STEPS_REACHED_ERROR_CODE,
        message: MAX_STEPS_REACHED_ERROR_MESSAGE,
      },
    }];
  }

  // A step-budget exit that reaches here parsed a structured result.
  if (!state.sawVisibleOutput && !stoppedAtStepBudget) {
    state.sawTerminalError = true;
    return [{
      event: "RunError",
      payload: {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      },
    }];
  }

  const events: AgUiEncodedEvent[] = [];
  appendEncodedEvents(events, closeOpenTextEvent(state));
  appendEncodedEvents(events, closeOpenReasoningEvent(state));

  let finishObject = state.finishObject;
  if (finishObject === undefined && structured) {
    let value = createMessageFinishObjectObservation(structured.data);
    if (!isMessageFinishMetadataValueWithinDurableBudget({ object: value })) {
      value = createMessageFinishObjectObservationWithinDurableBudget({}, structured.data);
    }
    finishObject = { value };
  }

  appendEncodedEvents(events, [{
    event: "RunFinished",
    payload: {
      metadata: state.metadata,
      // A schema-bound agent's parsed `outputSchema` value, which the API stores
      // as the run output. The `message-finish` snapshot wins, so values JSON
      // cannot represent arrive as the documented marker. Absent when the agent
      // declares no schema or the output did not parse; a parsed `null` is
      // still reported.
      ...(finishObject !== undefined ? { result: finishObject.value } : {}),
    },
  }]);

  return events;
}

function appendEncodedEvents(
  target: AgUiEncodedEvent[],
  entries: readonly AgUiEncodedEvent[],
): void {
  for (const entry of primordialArrayValues(entries)) primordialArrayPush(target, entry);
}
function combineEncodedEvents(
  groups: readonly (readonly AgUiEncodedEvent[])[],
): AgUiEncodedEvent[] {
  return primordialArrayFlatMap(groups, (group) => group);
}
