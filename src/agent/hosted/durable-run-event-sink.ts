import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { chainPrivatePromise, resolvePrivatePromise } from "#veryfront/security/private-promise.ts";
import { encodePrivateText, privateTextToLowerCase } from "#veryfront/security/private-text.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import {
  appendPrivateArray,
  mapPrivateArray,
  slicePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  IntrinsicPromise,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import type { ConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import type { ConversationRunMirrorSnapshot } from "../conversation/run-mirror.ts";
import {
  getPrivateRunEventAppendRequestByteLength,
  MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
} from "../conversation/run-event-limits.ts";
import {
  DurableRunEventPersistenceError,
  isPrivateConversationRunEvent,
} from "../conversation/private-run-event.ts";
import {
  type AgentRunEvent,
  type AgentRunEventSink,
  type AgentRunEventTimingOptions,
  type AgentRunModelCallContextEvent,
  createTimedAgentRunEventSink,
} from "../../runtime/model-call-context.ts";
import { agentLogger } from "#veryfront/utils";
import { aliasRunIdentity } from "#veryfront/runtime/run-identity.ts";
import {
  bindToolResultMirrorBarrier,
  waitForQueuedToolResults,
} from "#veryfront/runtime/tool-result-mirror-barrier.ts";
import {
  type AgentRunModelCallCaptureReceipt,
  readModelCallCaptureReceipt,
} from "#veryfront/runtime/model-call-capture-receipt.ts";

const numberIsFinite = Number.isFinite;
const ArrayIsArray = Array.isArray;
const ReflectApply = Reflect.apply;
const MathMax = Math.max;
const MathMin = Math.min;
const MathCeil = Math.ceil;
const MathFloor = Math.floor;
const NumberPrototypeToFixed = Number.prototype.toFixed;
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortController = AbortController;
const TaskAbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)!.get!;
const TaskAbort = AbortController.prototype.abort;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
const StringPrototypeSlice = String.prototype.slice;

const DEFAULT_DURABLE_RUN_EVENT_PERSISTENCE_TIMEOUT_MS = 30_000;
const persistenceTails = createPrivateWeakStore<
  ConversationRunChunkMirror,
  Promise<unknown> | undefined
>();

export { DurableRunEventPersistenceError } from "../conversation/private-run-event.ts";

function assertEnabled(snapshot: ConversationRunMirrorSnapshot): void {
  if (!snapshot.disabled) return;
  // `run_terminal` means the API already declared the run finished server-side
  // (a project delete cancels its in-flight runs first). Nothing the runtime
  // can still write is lost, and every other consumer of the reason treats it
  // as a clean stop (run-chunk-mirror.ts, hosted-chat-finalization.ts). The
  // dispatch is still refused, but as the runtime's abort shape rather than a
  // persistence failure.
  if (snapshot.disableReason === "run_terminal") {
    throw new DOMException(
      "Durable run event mirror stopped: the run is already terminal",
      "AbortError",
    );
  }
  const suffix = snapshot.disableReason === undefined ? "" : `: ${snapshot.disableReason}`;
  throw new DurableRunEventPersistenceError(
    `Required durable run event mirror is disabled${suffix}`,
  );
}

function isDrained(snapshot: ConversationRunMirrorSnapshot): boolean {
  return !snapshot.hasRetryTimer && !snapshot.inFlight && snapshot.pendingEventCount === 0 &&
    !snapshot.hasFlushTimer;
}

function assertDrained(snapshot: ConversationRunMirrorSnapshot): void {
  assertEnabled(snapshot);
  if (!isDrained(snapshot)) {
    throw new DurableRunEventPersistenceError("Required durable run event was not flushed");
  }
}

async function serializePersistence<T>(
  mirror: ConversationRunChunkMirror,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = persistenceTails.get(mirror) ?? resolvePrivatePromise();
  const current = chainPrivatePromise(previous, operation, operation);
  persistenceTails.set(mirror, current);
  try {
    return await current;
  } finally {
    if (persistenceTails.get(mirror) === current) {
      persistenceTails.set(mirror, undefined);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

const TRUNCATED_TEXT_SUFFIX = "… [truncated]";
const OMITTED_MESSAGE_NOTICE = "[veryfront] Model call context truncated for audit.";

function getUtf8ByteLength(value: string): number {
  return privateByteLength(encodePrivateText(value));
}

function mathMax(left: number, right: number): number {
  return ReflectApply(MathMax, Math, [left, right]) as number;
}

function mathMin(left: number, right: number): number {
  return ReflectApply(MathMin, Math, [left, right]) as number;
}

function mathCeil(value: number): number {
  return ReflectApply(MathCeil, Math, [value]) as number;
}

function mathFloor(value: number): number {
  return ReflectApply(MathFloor, Math, [value]) as number;
}

function numberToFixed(value: number, digits: number): string {
  return ReflectApply(NumberPrototypeToFixed, value, [digits]) as string;
}

function stringCharCodeAt(value: string, index: number): number {
  return ReflectApply(StringPrototypeCharCodeAt, value, [index]) as number;
}

function stringSlice(value: string, start: number, end?: number): string {
  return ReflectApply(StringPrototypeSlice, value, [start, end]) as string;
}

/** Clamp to a UTF-8 byte budget without splitting a surrogate pair. */
function truncateTextToBytes(value: string, maxBytes: number): string {
  if (getUtf8ByteLength(value) <= maxBytes) return value;
  const budget = mathMax(0, maxBytes - getUtf8ByteLength(TRUNCATED_TEXT_SUFFIX));
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = mathCeil((low + high) / 2);
    if (getUtf8ByteLength(stringSlice(value, 0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  // Never cut between a surrogate pair; step back onto a whole code point.
  const previous = low > 0 ? stringCharCodeAt(value, low - 1) : -1;
  const end = previous >= 0xd800 && previous <= 0xdbff ? low - 1 : low;
  return `${stringSlice(value, 0, end)}${TRUNCATED_TEXT_SUFFIX}`;
}

function truncateMessageTextParts(message: unknown, maxTextBytes: number): unknown {
  if (!isRecord(message) || !ArrayIsArray(message.content)) return message;
  return {
    ...message,
    content: mapPrivateArray(
      message.content,
      (part) =>
        isRecord(part) && typeof part.text === "string"
          ? { ...part, text: truncateTextToBytes(part.text, maxTextBytes) }
          : part,
    ),
  };
}

function buildTruncationNotice(input: {
  originalByteLength: number;
  omittedMessageCount: number;
  omittedResponseSchema: boolean;
  omittedRequestControls: boolean;
  omittedModelMetadata: boolean;
}): unknown {
  return {
    role: "system",
    content:
      `${OMITTED_MESSAGE_NOTICE} Original ${
        formatMebibytes(input.originalByteLength)
      } exceeded the ${
        formatMebibytes(MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES)
      } append limit; ${input.omittedMessageCount} message(s) omitted` +
      `${input.omittedResponseSchema ? "; response schema omitted" : ""}` +
      `${input.omittedRequestControls ? "; request controls omitted" : ""}` +
      `${input.omittedModelMetadata ? "; model metadata omitted" : ""}. The model call was not ` +
      `dispatched — this record is an excerpt, not the context that was sent.`,
  };
}

/**
 * Fit an oversized model call context inside the append budget.
 *
 * Private run events are exempt from `normalizeConversationRunEvent`'s size clamp,
 * so nothing upstream shrinks them and the raw event is what gets sent. Rather
 * than lose the run's remaining events by disposing the mirror, the context is
 * reduced to fit and led by a notice message saying what was cut, so it can never
 * be read as the context that was actually sent. Newest messages are kept — they
 * are what someone reading a failed run is looking for.
 *
 * The notice lives inside `messages` rather than in new top-level fields on
 * purpose: `isPrivateConversationRunEvent` allows only `type`, `messages` and
 * `tools`, and any extra key makes normalization throw — which this sink would
 * then treat as a persistence failure and dispose the mirror, reintroducing the
 * exact loss this function exists to prevent.
 */
function truncatePrivateRunEventToLimit(
  event: Record<string, unknown>,
  originalByteLength: number,
): { event: Record<string, unknown>; omittedMessageCount: number } {
  const messages = ArrayIsArray(event.messages) ? event.messages : [];
  const tools = ArrayIsArray(event.tools) ? event.tools : undefined;
  let request = event.request;
  let omittedResponseSchema = false;
  let omittedRequestControls = false;
  let omittedModelMetadata = false;
  let model = event.model;

  const build = (
    kept: unknown[],
    omittedMessageCount: number,
    keepTools: boolean,
  ): Record<string, unknown> => {
    const builtMessages = [
      buildTruncationNotice({
        originalByteLength,
        omittedMessageCount,
        omittedResponseSchema,
        omittedRequestControls,
        omittedModelMetadata,
      }),
    ];
    appendPrivateArray(builtMessages, kept);
    return {
      type: event.type,
      // Clamped legacy audit records cannot acknowledge complete prepared input.
      // Deliberately exclude modelCallId so they cannot issue a capture receipt.
      ...(model === undefined ? {} : { model }),
      ...(request === undefined ? {} : { request }),
      messages: builtMessages,
      ...(tools === undefined ? {} : { tools: keepTools ? tools : [] }),
      ...(event.elapsedMs === undefined ? {} : { elapsedMs: event.elapsedMs }),
      ...(event.emittedAt === undefined ? {} : { emittedAt: event.emittedAt }),
    };
  };

  const fits = (candidate: Record<string, unknown>): boolean =>
    getPrivateRunEventAppendRequestByteLength(candidate) <=
      MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES;

  if (model !== undefined && !fits(build([], 0, false))) {
    const savedRequest = request;
    request = undefined;
    const modelAloneFits = fits(build([], 0, false));
    request = savedRequest;
    if (!modelAloneFits) {
      model = undefined;
      omittedModelMetadata = true;
    }
  }

  // A response schema is kept unchanged when it fits. When it alone keeps even a
  // message-free record over the limit, omit it so the audit record can be written.
  if (isRecord(request) && request.responseFormat !== undefined && !fits(build([], 0, false))) {
    const { responseFormat: _omitted, ...requestWithoutResponseFormat } = request;
    request = requestWithoutResponseFormat;
    omittedResponseSchema = true;
  }

  // Keep controls and identity intact unless even the metadata-only record cannot fit.
  // Omitted audit metadata never substitutes a fabricated identity or capture receipt.
  if (request !== undefined && !fits(build([], 0, false))) {
    request = undefined;
    omittedRequestControls = true;
  }
  if (model !== undefined && !fits(build([], 0, false))) {
    model = undefined;
    omittedModelMetadata = true;
  }

  // Clamp message text progressively; each pass quarters the per-part budget.
  for (
    let maxTextBytes = 64 * 1024;
    maxTextBytes >= 256;
    maxTextBytes = mathFloor(maxTextBytes / 4)
  ) {
    const candidate = build(
      mapPrivateArray(messages, (message) => truncateMessageTextParts(message, maxTextBytes)),
      0,
      true,
    );
    if (fits(candidate)) return { event: candidate, omittedMessageCount: 0 };
  }

  // Still over: drop the oldest messages, keeping the most recent ones.
  const clamped = mapPrivateArray(messages, (message) => truncateMessageTextParts(message, 256));
  for (let keep = mathMin(clamped.length, 8); keep >= 1; keep--) {
    const candidate = build(slicePrivateArray(clamped, -keep), clamped.length - keep, true);
    if (fits(candidate)) return { event: candidate, omittedMessageCount: clamped.length - keep };
  }

  // Last resort: notice only, and drop tools — the remaining bulk can only be there.
  const bare = build([], clamped.length, false);
  if (!fits(bare)) {
    throw new DurableRunEventPersistenceError(
      "Run event append request exceeds the supported payload size and could not be reduced",
    );
  }
  return { event: bare, omittedMessageCount: clamped.length };
}

function formatMebibytes(bytes: number): string {
  return `${numberToFixed(bytes / (1024 * 1024), 1)} MiB`;
}

/**
 * What the sink decided to write, and whether the model call may proceed.
 *
 * An oversized context is reduced and persisted so an operator can still see
 * what the run tried to send, but `oversize` is set so the caller refuses the
 * dispatch. Recording a partial context must never be mistaken for having
 * recorded the real one.
 */
type ResolvedRunEvent = {
  event: unknown;
  oversize?: { originalByteLength: number; omittedMessageCount: number };
};

function resolvePersistableEvent(event: unknown): ResolvedRunEvent {
  // An exact embedding body cannot become a generation-style audit excerpt.
  if (
    isRecord(event) && event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
    event.kind === "embedding"
  ) {
    if (!isPrivateConversationRunEvent(event)) {
      throw new DurableRunEventPersistenceError(
        "Embedding model call context is invalid or exceeds its payload limit",
      );
    }
    return { event };
  }
  const requestByteLength = getPrivateRunEventAppendRequestByteLength(event);
  if (!numberIsFinite(requestByteLength)) {
    throw new DurableRunEventPersistenceError("Run event is not serializable");
  }
  if (requestByteLength <= MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES) {
    return { event };
  }
  if (!isRecord(event)) {
    throw new DurableRunEventPersistenceError(
      "Run event append request exceeds the supported payload size",
    );
  }

  const truncated = truncatePrivateRunEventToLimit(event, requestByteLength);
  return {
    event: truncated.event,
    oversize: {
      originalByteLength: requestByteLength,
      omittedMessageCount: truncated.omittedMessageCount,
    },
  };
}

function isModelCallContextEvent(event: AgentRunEvent): event is AgentRunModelCallContextEvent {
  return event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" && !("kind" in event);
}

function buildOversizeError(
  oversize: { originalByteLength: number; omittedMessageCount: number },
): DurableRunEventPersistenceError {
  return new DurableRunEventPersistenceError(
    `Run event append request exceeds the supported payload size: model call context was ` +
      `${formatMebibytes(oversize.originalByteLength)}, limit is ` +
      `${formatMebibytes(MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES)}. ` +
      `A truncated record was persisted for audit and the model call was not dispatched. ` +
      `Reduce conversation history or large tool results before retrying.`,
  );
}

function getAbortReason(signal: AbortSignal): unknown {
  return getAbortSignalReason(signal) ??
    new DOMException("This operation was aborted", "AbortError");
}

async function withPersistenceDeadline<T>(input: {
  operation: (abortSignal: AbortSignal) => Promise<T>;
  abortSignal?: AbortSignal;
  timeoutMs: number;
}): Promise<T> {
  if (input.abortSignal && isAbortSignalAborted(input.abortSignal)) {
    throw getAbortReason(input.abortSignal);
  }
  const controller = new TaskAbortController();
  const signal = ReflectApply(TaskAbortControllerSignalGetter, controller, []) as AbortSignal;
  const timeoutError = new DurableRunEventPersistenceError(
    "Durable run event persistence timed out",
  );
  const timeout = TaskSetTimeout(
    () => ReflectApply(TaskAbort, controller, [timeoutError]),
    input.timeoutMs,
  );
  const onCallerAbort = () =>
    ReflectApply(TaskAbort, controller, [getAbortReason(input.abortSignal!)]);
  if (input.abortSignal) addAbortSignalListenerOnce(input.abortSignal, onCallerAbort);
  let rejectAbort: (reason: unknown) => void = () => {};
  const onAbort = () => rejectAbort(getAbortReason(signal));
  const aborted = new IntrinsicPromise<never>((_resolve, reject) => {
    rejectAbort = reject;
    addAbortSignalListenerOnce(signal, onAbort);
  });
  try {
    return await new IntrinsicPromise<T>((resolve, reject) => {
      void primordialPromiseThen(aborted, resolve, reject);
      void primordialPromiseThen(input.operation(signal), resolve, reject);
    });
  } finally {
    TaskClearTimeout(timeout);
    if (input.abortSignal) removeAbortSignalListener(input.abortSignal, onCallerAbort);
    removeAbortSignalListener(signal, onAbort);
  }
}

/** Create the internal fail-closed sink used by hosted durable runs. */
export function createDurableRunEventSink(input: {
  mirror: ConversationRunChunkMirror;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  timing?: AgentRunEventTimingOptions;
}): AgentRunEventSink {
  const sink = createTimedAgentRunEventSink(async (event) => {
    let oversize: ResolvedRunEvent["oversize"];
    let captureReceipt: AgentRunModelCallCaptureReceipt | undefined;
    try {
      assertEnabled(input.mirror.getSnapshot());
      const resolved = resolvePersistableEvent(event);
      oversize = resolved.oversize;
      const persistableEvent = resolved.event as typeof event;
      captureReceipt = await serializePersistence(input.mirror, async () => {
        return await withPersistenceDeadline({
          abortSignal: input.abortSignal,
          timeoutMs: input.timeoutMs ?? DEFAULT_DURABLE_RUN_EVENT_PERSISTENCE_TIMEOUT_MS,
          operation: async (abortSignal) => {
            if (isModelCallContextEvent(event)) {
              await waitForQueuedToolResults(input.mirror, event.messages, abortSignal);
            }
            const snapshot = input.mirror.getSnapshot();
            assertEnabled(snapshot);
            if (!isDrained(snapshot)) {
              assertDrained(
                await input.mirror.flush({
                  abortSignal,
                  throwOnTimeoutRetry: true,
                  waitForRetries: true,
                }),
              );
            }
            const privateEmbedding = event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
              "kind" in event && event.kind === "embedding";
            await input.mirror.appendEvents([{ ...persistableEvent }], { abortSignal });
            throwIfAbortSignalAborted(abortSignal);
            if (!privateEmbedding) {
              assertDrained(
                await input.mirror.flush({
                  abortSignal,
                  throwOnTimeoutRetry: true,
                  waitForRetries: true,
                }),
              );
              assertDrained(input.mirror.getSnapshot());
            }
            if (
              oversize || event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" ||
              event.modelCallId === undefined
            ) {
              return undefined;
            }
            const modelCallId = event.modelCallId;
            const receipt = readModelCallCaptureReceipt(
              input.mirror.takeModelCallCaptureReceipt?.(modelCallId),
            );
            if (
              receipt === undefined ||
              privateTextToLowerCase(receipt.modelCallId) !==
                privateTextToLowerCase(modelCallId) ||
              ("kind" in event
                ? !("kind" in receipt) || receipt.kind !== "embedding" ||
                  receipt.requestSha256 !== event.embedding.requestSha256
                : "kind" in receipt)
            ) {
              throw new DurableRunEventPersistenceError(
                "Durable model capture receipt is missing or invalid",
              );
            }
            return receipt;
          },
        });
      });
    } catch (error) {
      input.mirror.dispose();
      throw error;
    }

    if (oversize) {
      // The gate, deliberately after a successful write: the truncated record is
      // durable so an operator can see what the run tried to send, and the mirror
      // stays alive so the run's later events — including its failure — still
      // persist. Only the model dispatch is refused.
      agentLogger.warn(
        "[durableRunEventSink] Model call context exceeded the append limit; dispatch refused",
        {
          originalByteLength: oversize.originalByteLength,
          limitByteLength: MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
          omittedMessageCount: oversize.omittedMessageCount,
        },
      );
      throw buildOversizeError(oversize);
    }
    return captureReceipt;
  }, input.timing ?? input.mirror.timing);
  bindToolResultMirrorBarrier(sink, input.mirror);
  aliasRunIdentity(input.mirror, sink);
  return sink;
}
