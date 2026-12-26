import { privateTextToLowerCase } from "#veryfront/security/private-text.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { readModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import {
  readEmbeddingCallDescriptor,
  selectRunEventAppendEndpoint,
} from "#veryfront/runtime/embedding-model-call-context.ts";
import { chainPrivatePromise, resolvePrivatePromise } from "#veryfront/security/private-promise.ts";
import { IntrinsicPromise } from "#veryfront/platform/compat/primordials/promise.ts";
import { throwIfAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import type { AgentRunModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import {
  acknowledgeMirroredToolResult,
  disposeToolResultMirrorBarrier,
  enableToolResultMirrorBarrier,
} from "#veryfront/runtime/tool-result-mirror-barrier.ts";
import {
  getToolCallOccurrence,
  isObservedToolResultStart,
} from "#veryfront/runtime/tool-call-occurrence-carrier.ts";
import {
  type ConversationRunRuntimeObservation,
  getRuntimeObservation,
  type PrivateRuntimeObservation,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  type AgentRunEventTimingOptions,
  createAgentRunEventTimingAnchor,
} from "../../runtime/model-call-context.ts";
import { type ConversationRunEvent, ConversationRunEventEncoder } from "./run-events.ts";
import {
  type ConversationRunMirror,
  type ConversationRunMirrorHighBacklogState,
  type ConversationRunMirrorRetryScheduledState,
  type ConversationRunMirrorSnapshot,
  type ConversationRunMirrorStoppedState,
  type ConversationRunQueueFlush,
  createConversationRunMirror,
} from "./run-mirror.ts";
import {
  prepareConversationRunChunkEvents,
  prepareConversationRunExternalEvents,
  toConversationRunStreamEvent,
} from "./run-event-preparation.ts";
import {
  type ConversationRunEventQueueController,
  createConversationRunEventQueueController,
} from "./durable.ts";

function acknowledgeMirroredResults(
  mirror: ConversationRunChunkMirror,
  events: ConversationRunEvent[],
): void {
  for (const event of events) {
    if (event.type === "TOOL_CALL_RESULT" && typeof event.toolCallId === "string") {
      acknowledgeMirroredToolResult(mirror, event.toolCallId);
    }
  }
}

const DEFAULT_IMMEDIATE_FLUSH_EVENT_COUNT = 24;
const DEFAULT_MAX_CURSOR_RESYNCS_PER_FLUSH = 3;
const DEFAULT_HOSTED_CHUNK_MIRROR_BATCH_SIZE = 24;
const DEFAULT_HOSTED_CHUNK_MIRROR_HIGH_BACKLOG_EVENT_COUNT = 500;

/** Public API contract for conversation run chunk mirror. */
export interface ConversationRunChunkMirror {
  readonly timing?: AgentRunEventTimingOptions;
  handleChunk(chunk: ChatUiMessageChunk<ChatMessageMetadata>): Promise<void>;
  appendEvents(
    events: ConversationRunEvent[],
    options?: { abortSignal?: AbortSignal },
  ): Promise<void>;
  /** Consume an exact persisted capture receipt, independently of batch cursors. */
  takeModelCallCaptureReceipt?(modelCallId: string): AgentRunModelCallCaptureReceipt | undefined;
  takeToolCallAdmissionReceipt?(occurrenceId: string): AgentRunToolCallAdmissionReceipt | undefined;
  flush(options?: {
    abortSignal?: AbortSignal;
    throwOnTimeoutRetry?: boolean;
    /** Wait through scheduled retries. Requires a caller-owned abort signal. */
    waitForRetries?: boolean;
  }): Promise<ConversationRunMirrorSnapshot>;
  getSnapshot(): ReturnType<ConversationRunMirror["getSnapshot"]>;
  dispose(): void;
}

/** Public API contract for conversation run chunk mirror prepared chunk. */
export interface ConversationRunChunkMirrorPreparedChunk {
  chunk: ChatUiMessageChunk<ChatMessageMetadata>;
  events: ConversationRunEvent[];
}

/** Public API contract for conversation run chunk mirror prepared events. */
export interface ConversationRunChunkMirrorPreparedEvents {
  events: ConversationRunEvent[];
}

/** Input payload for conversation run chunk mirror prepare chunk events. */
export interface ConversationRunChunkMirrorPrepareChunkEventsInput {
  chunk: ChatUiMessageChunk<ChatMessageMetadata>;
  defaultPrepare: () => ConversationRunEvent[];
}

/** Input payload for conversation run chunk mirror prepare external events. */
export interface ConversationRunChunkMirrorPrepareExternalEventsInput {
  events: ConversationRunEvent[];
  defaultPrepare: () => ConversationRunEvent[];
}

interface ConversationRunChunkMirrorSharedOptions {
  /** Trusted hosted mode; normal start chunks must carry a private occurrence sidecar. */
  toolCallAdmissions?: true;
  /** Trusted hosted mode; runtime-observation sidecars select exact durable events. */
  runtimeObservations?: true;
  immediateFlushEventCount?: number;
  encoder?: ConversationRunEventEncoder;
  flushDelayMs?: number;
  getRetryDelayMs?: (consecutiveFailures: number) => number;
  highBacklogEventCount?: number;
  onHighBacklog?: (state: ConversationRunMirrorHighBacklogState) => Promise<void> | void;
  onRetryScheduled?: (state: ConversationRunMirrorRetryScheduledState) => Promise<void> | void;
  onStopped?: (state: ConversationRunMirrorStoppedState) => Promise<void> | void;
  runQueueFlush?: ConversationRunQueueFlush;
  prepareChunkEvents?: (
    input: ConversationRunChunkMirrorPrepareChunkEventsInput,
  ) => Promise<ConversationRunEvent[]> | ConversationRunEvent[];
  prepareExternalEvents?: (
    input: ConversationRunChunkMirrorPrepareExternalEventsInput,
  ) => Promise<ConversationRunEvent[]> | ConversationRunEvent[];
  onChunkPrepared?: (input: ConversationRunChunkMirrorPreparedChunk) => Promise<void> | void;
  onExternalEventsPrepared?: (
    input: ConversationRunChunkMirrorPreparedEvents,
  ) => Promise<void> | void;
}

/** Options accepted by conversation run chunk mirror queue. */
export interface ConversationRunChunkMirrorQueueOptions
  extends ConversationRunChunkMirrorSharedOptions {
  queueController: ConversationRunEventQueueController;
}

/** Options accepted by conversation run chunk mirror API. */
export interface ConversationRunChunkMirrorApiOptions
  extends ConversationRunChunkMirrorSharedOptions {
  authToken: string;
  /** Host-owned renewable credential reader; ordinary callers retain the fixed token. */
  getAuthToken?: () => string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  latestEventId: number;
  latestExternalEventSequence?: number;
  maxEventsPerBatch?: number;
  maxCursorResyncsPerFlush?: number;
  /** Explicit host-owned transport for trusted runtime composition and tests. */
  fetch?: typeof globalThis.fetch;
}

/** Options accepted by conversation run chunk mirror. */
export type ConversationRunChunkMirrorOptions =
  | ConversationRunChunkMirrorQueueOptions
  | ConversationRunChunkMirrorApiOptions;

/** Public API contract for hosted conversation run chunk mirror trace attributes. */
export type HostedConversationRunChunkMirrorTraceAttributes = Record<
  string,
  string | number | boolean | null | undefined
>;

/** Public API contract for hosted conversation run chunk mirror instrumentation. */
export interface HostedConversationRunChunkMirrorInstrumentation {
  trace?: <T>(operationName: string, operation: () => Promise<T>) => Promise<T>;
  setTraceAttributes?: (attributes: HostedConversationRunChunkMirrorTraceAttributes) => void;
  debug?: (message: string, metadata: Record<string, unknown>) => void;
  warn?: (message: string, metadata: Record<string, unknown>) => void;
  error?: (message: string, metadata: Record<string, unknown>) => void;
}

/** Options accepted by hosted conversation run chunk mirror. */
export interface HostedConversationRunChunkMirrorOptions {
  /** Trusted opt-in using the normal private append transport. */
  toolCallAdmissions?: true;
  /** Trusted opt-in using the normal private append transport. */
  runtimeObservations?: true;
  authToken: string;
  /** Host-owned renewable credential reader; ordinary callers retain the fixed token. */
  getAuthToken?: () => string;
  apiUrl: string;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  latestEventId: number;
  latestExternalEventSequence?: number;
  batchSize?: number;
  highBacklogEventCount?: number;
  instrumentation?: HostedConversationRunChunkMirrorInstrumentation;
  runQueueFlush?: ConversationRunQueueFlush;
  /** Explicit host-owned transport for trusted runtime composition and tests. */
  fetch?: typeof globalThis.fetch;
}

function resolveQueueController(
  input: ConversationRunChunkMirrorOptions,
): ConversationRunEventQueueController {
  if ("queueController" in input) {
    return input.queueController;
  }

  const maxEventsPerBatch = input.maxEventsPerBatch ?? DEFAULT_IMMEDIATE_FLUSH_EVENT_COUNT;
  return createConversationRunEventQueueController({
    authToken: input.authToken,
    ...("getAuthToken" in input && input.getAuthToken ? { getAuthToken: input.getAuthToken } : {}),
    apiUrl: input.apiUrl,
    conversationId: input.conversationId,
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence ?? 0,
    maxEventsPerBatch,
    maxCursorResyncsPerFlush: input.maxCursorResyncsPerFlush ??
      DEFAULT_MAX_CURSOR_RESYNCS_PER_FLUSH,
    fetch: input.fetch,
  });
}

function isRuntimeObservationEvent(
  event: ConversationRunEvent,
  observation: PrivateRuntimeObservation,
): boolean {
  switch (observation.kind) {
    case "execution_entry":
      return event.type === "RUNTIME_EVENT_RECORDED";
    case "step_started":
      return event.type === "STEP_STARTED" && event.stepId === observation.stepId;
    case "step_ended":
      return event.type === "STEP_FINISHED" && event.stepId === observation.stepId;
    case "step_message":
      return event.type === "TEXT_MESSAGE_START" ||
        event.type === "TEXT_MESSAGE_CONTENT" ||
        event.type === "TEXT_MESSAGE_END" ||
        event.type === "REASONING_MESSAGE_START" ||
        event.type === "REASONING_MESSAGE_CONTENT" ||
        event.type === "REASONING_MESSAGE_END";
    default: {
      const _exhaustive: never = observation;
      return _exhaustive;
    }
  }
}

function selectRuntimeObservations(input: {
  events: ConversationRunEvent[];
  observation?: PrivateRuntimeObservation;
}): ConversationRunRuntimeObservation[] {
  if (!input.observation) return [];
  const observations = input.events.flatMap((event, eventIndex) =>
    isRuntimeObservationEvent(event, input.observation!)
      ? [{ observation: input.observation!, eventIndex }]
      : []
  );
  if (observations.length === 0) {
    throw new TypeError("Hosted runtime observation has no exact durable event");
  }
  if (input.observation.kind !== "step_message" && observations.length !== 1) {
    throw new TypeError("Hosted runtime observation must select one exact durable event");
  }
  return observations;
}

/** Create conversation run chunk mirror. */
export function createConversationRunChunkMirror(
  input: ConversationRunChunkMirrorOptions,
): ConversationRunChunkMirror {
  // The mirror owns one encoder for the whole run, so a clock installed here
  // makes every durable event carry a run-relative `elapsedMs`. Runs are
  // headless -- a scheduled run has no client attached -- so this is the only
  // point that observes emission time. Callers injecting their own encoder
  // choose their own clock, or none.
  const getEncoderTimingAnchor = input.encoder?.getTimingAnchor;
  const timing = typeof getEncoderTimingAnchor === "function"
    ? getEncoderTimingAnchor.call(input.encoder) ?? createAgentRunEventTimingAnchor()
    : createAgentRunEventTimingAnchor();
  const encoder = input.encoder ?? new ConversationRunEventEncoder(timing);
  const immediateFlushEventCount = input.immediateFlushEventCount ??
    DEFAULT_IMMEDIATE_FLUSH_EVENT_COUNT;
  const queueController = resolveQueueController(input);
  const mirror = createConversationRunMirror({
    queueController,
    immediateFlushEventCount,
    ...(input.flushDelayMs !== undefined ? { flushDelayMs: input.flushDelayMs } : {}),
    ...(input.getRetryDelayMs ? { getRetryDelayMs: input.getRetryDelayMs } : {}),
    ...(input.highBacklogEventCount !== undefined
      ? { highBacklogEventCount: input.highBacklogEventCount }
      : {}),
    ...(input.onHighBacklog ? { onHighBacklog: input.onHighBacklog } : {}),
    ...(input.onRetryScheduled ? { onRetryScheduled: input.onRetryScheduled } : {}),
    ...(input.onStopped ? { onStopped: input.onStopped } : {}),
    ...(input.runQueueFlush ? { runQueueFlush: input.runQueueFlush } : {}),
  });

  // Reserve before preparation awaits: every producer shares the same queue.
  const producerContext = createPrivateAsyncLocalStorage<boolean>();
  let producerTail: Promise<unknown> = resolvePrivatePromise();
  let disposed = false;
  const privateCaptureReceipts = createPrivateMap<string, AgentRunModelCallCaptureReceipt>();
  function serializeProducer<T>(operation: () => Promise<T>): Promise<T> {
    if (producerContext.getStore()) {
      return new IntrinsicPromise((_, reject) =>
        reject(new Error("Run mirror preparation cannot reenter its producer queue"))
      );
    }
    const pending = chainPrivatePromise(producerTail, () => producerContext.run(true, operation));
    producerTail = chainPrivatePromise(pending, () => undefined, () => undefined);
    return pending;
  }
  function assertPrivateDrained(snapshot: ConversationRunMirrorSnapshot): void {
    if (snapshot.disabled) {
      throw new Error(`Required durable run event mirror is disabled: ${snapshot.disableReason}`);
    }
    if (disposed || snapshot.pendingEventCount || snapshot.inFlight || snapshot.hasRetryTimer) {
      throw new Error("Required durable run event mirror did not drain");
    }
  }

  const result: ConversationRunChunkMirror = {
    timing,
    takeModelCallCaptureReceipt(modelCallId) {
      const receipt = privateCaptureReceipts.get(privateTextToLowerCase(modelCallId));
      if (receipt) {
        privateCaptureReceipts.delete(privateTextToLowerCase(modelCallId));
        return receipt;
      }
      return queueController.takeModelCallCaptureReceipt?.(modelCallId);
    },
    takeToolCallAdmissionReceipt(occurrenceId) {
      return queueController.takeToolCallAdmissionReceipt?.(occurrenceId);
    },
    handleChunk(chunk) {
      return serializeProducer(async () => {
        if (disposed || mirror.getSnapshot().disabled) {
          return;
        }

        const runtimeObservation = input.runtimeObservations
          ? getRuntimeObservation(chunk)
          : undefined;
        const defaultPrepare = () =>
          runtimeObservation
            ? prepareConversationRunExternalEvents(
              encoder.encodeObserved(toConversationRunStreamEvent(chunk), runtimeObservation),
            )
            : prepareConversationRunChunkEvents([chunk], encoder);
        const events = await (input.prepareChunkEvents?.({
          chunk,
          defaultPrepare,
        }) ?? defaultPrepare());
        await input.onChunkPrepared?.({ chunk, events });
        if (disposed || mirror.getSnapshot().disabled || events.length === 0) {
          return;
        }

        const runtimeObservations = input.runtimeObservations
          ? selectRuntimeObservations({ events, observation: runtimeObservation })
          : [];
        if (
          input.toolCallAdmissions && chunk.type === "tool-input-start" &&
          !isObservedToolResultStart(chunk)
        ) {
          const occurrenceId = getToolCallOccurrence(chunk);
          const startIndices = events.flatMap((event, eventIndex) =>
            event.type === "TOOL_CALL_START" && event.toolCallId === chunk.toolCallId
              ? [eventIndex]
              : []
          );
          if (!occurrenceId || startIndices.length !== 1) {
            throw new TypeError("Hosted tool start has no exact private occurrence");
          }
          mirror.enqueue(events, {
            toolCallStarts: [{ occurrenceId, eventIndex: startIndices[0]! }],
            ...(runtimeObservations.length > 0 ? { runtimeObservations } : {}),
          });
        } else if (runtimeObservations.length > 0) {
          mirror.enqueue(events, { runtimeObservations });
        } else {
          mirror.enqueue(events);
        }
        acknowledgeMirroredResults(result, events);
      });
    },
    appendEvents(events, options) {
      return serializeProducer(async () => {
        if (disposed || mirror.getSnapshot().disabled || events.length === 0) {
          return;
        }

        if (options?.abortSignal) throwIfAbortSignalAborted(options.abortSignal);
        const privateEmbedding = selectRunEventAppendEndpoint(events) === "embedding-contexts";
        try {
          const flushOptions = {
            ...(options?.abortSignal
              ? { abortSignal: options.abortSignal, waitForRetries: true }
              : {}),
            throwOnTimeoutRetry: true,
          };
          if (privateEmbedding) assertPrivateDrained(await mirror.flush(flushOptions));
          const stampedEvents = encoder.stamp(events);
          const preparedEvents = await (input.prepareExternalEvents?.({
            events: stampedEvents,
            defaultPrepare: () => prepareConversationRunExternalEvents(stampedEvents),
          }) ?? prepareConversationRunExternalEvents(stampedEvents));
          const normalizedEvents = prepareConversationRunExternalEvents(
            encoder.stamp(preparedEvents),
          );
          await input.onExternalEventsPrepared?.({ events: normalizedEvents });
          if (disposed || mirror.getSnapshot().disabled || normalizedEvents.length === 0) {
            return;
          }

          if (options?.abortSignal) throwIfAbortSignalAborted(options.abortSignal);
          // Preparation cannot change which transport boundary this operation owns.
          if (
            (selectRunEventAppendEndpoint(normalizedEvents) === "embedding-contexts") !==
              privateEmbedding
          ) {
            throw new TypeError("Run mirror preparation changed the append endpoint");
          }
          mirror.enqueue(normalizedEvents);
          if (privateEmbedding) {
            assertPrivateDrained(await mirror.flush(flushOptions));
            for (const event of normalizedEvents) {
              const descriptor = readEmbeddingCallDescriptor(event.embedding);
              const receipt = typeof event.modelCallId === "string"
                ? readModelCallCaptureReceipt(
                  queueController.takeModelCallCaptureReceipt?.(event.modelCallId),
                )
                : undefined;
              if (
                !descriptor || !receipt || !("kind" in receipt) ||
                receipt.kind !== "embedding" || !("requestSha256" in receipt) ||
                typeof event.modelCallId !== "string" ||
                privateTextToLowerCase(receipt.modelCallId) !==
                  privateTextToLowerCase(event.modelCallId) ||
                receipt.requestSha256 !== descriptor.requestSha256
              ) {
                disposed = true;
                mirror.dispose();
                throw new Error("Durable model capture receipt is missing or invalid");
              }
              privateCaptureReceipts.set(privateTextToLowerCase(receipt.modelCallId), receipt);
            }
          }
        } catch (error) {
          if (privateEmbedding) {
            disposed = true;
            privateCaptureReceipts.clear();
            mirror.dispose();
          }
          throw error;
        }
      });
    },
    flush(options) {
      return serializeProducer(() => mirror.flush(options));
    },
    getSnapshot() {
      return mirror.getSnapshot();
    },
    dispose() {
      disposed = true;
      disposeToolResultMirrorBarrier(result);
      mirror.dispose();
    },
  };
  if (input.runtimeObservations) enableToolResultMirrorBarrier(result);
  return result;
}

function createHostedChunkMirrorRetryMetadata(input: {
  conversationId: string;
  runId: string;
  errorMessage: string;
  retryDelayMs: number;
  pendingEventCount: number;
  consecutiveFailures: number;
}): Record<string, unknown> {
  return {
    conversationId: input.conversationId,
    runId: input.runId,
    error: input.errorMessage,
    retryDelayMs: input.retryDelayMs,
    pendingEventCount: input.pendingEventCount,
    consecutiveFailures: input.consecutiveFailures,
  };
}

async function runHostedChunkMirrorTrace<T>(
  instrumentation: HostedConversationRunChunkMirrorInstrumentation | undefined,
  operationName: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (instrumentation?.trace) {
    return await instrumentation.trace(operationName, operation);
  }

  return await operation();
}

// Retries are self-healing and back off to only a few seconds, so logging
// every attempt at error level turns one degraded append window into a Sentry
// error every few seconds per active run (VERYFRONT-AGENT-3). Escalate
// exactly once per failure streak, at the attempt where the streak first
// reaches this threshold: the counter increments by one per scheduled retry
// and resets to zero on a successful flush, so strict equality fires once
// and re-arms after recovery. Terminal stop/disable paths report at error
// level separately.
const HOSTED_CHUNK_MIRROR_RETRY_ERROR_THRESHOLD = 5;

function recordHostedChunkMirrorRetryScheduled(input: {
  instrumentation: HostedConversationRunChunkMirrorInstrumentation | undefined;
  conversationId: string;
  runId: string;
  flushAttempt: ConversationRunMirrorRetryScheduledState;
}): void {
  const metadata = createHostedChunkMirrorRetryMetadata({
    conversationId: input.conversationId,
    runId: input.runId,
    errorMessage: input.flushAttempt.errorMessage ?? "Conversation run append failed",
    retryDelayMs: input.flushAttempt.retryDelayMs,
    pendingEventCount: input.flushAttempt.pendingEventCount,
    consecutiveFailures: input.flushAttempt.consecutiveFailures,
  });
  const message = "Durable run mirror flush failed; queued for retry";
  if (input.flushAttempt.consecutiveFailures === HOSTED_CHUNK_MIRROR_RETRY_ERROR_THRESHOLD) {
    input.instrumentation?.error?.(message, metadata);
    return;
  }

  input.instrumentation?.warn?.(message, metadata);
}

function recordHostedChunkMirrorHighBacklog(input: {
  instrumentation: HostedConversationRunChunkMirrorInstrumentation | undefined;
  conversationId: string;
  runId: string;
  backlog: ConversationRunMirrorHighBacklogState;
}): void {
  input.instrumentation?.warn?.("Durable run mirror backlog is high", {
    conversationId: input.conversationId,
    runId: input.runId,
    pendingEventCount: input.backlog.pendingEventCount,
    consecutiveFailures: input.backlog.consecutiveFailures,
    threshold: input.backlog.threshold,
  });
}

function recordHostedChunkMirrorStopped(input: {
  instrumentation: HostedConversationRunChunkMirrorInstrumentation | undefined;
  conversationId: string;
  runId: string;
  flushAttempt: ConversationRunMirrorStoppedState;
}): void {
  if (input.flushAttempt.disableReason === "cursor_resyncs_exhausted") {
    input.instrumentation?.error?.(
      "Disabling durable run mirroring after repeated cursor resync failures",
      {
        conversationId: input.conversationId,
        runId: input.runId,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "invalid_event_batch") {
    input.instrumentation?.error?.(
      "Stopping durable run mirroring after a local append batch contract violation; no request was sent",
      {
        conversationId: input.conversationId,
        runId: input.runId,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "invalid_acknowledgement") {
    input.instrumentation?.error?.(
      "Stopping durable run mirroring after an invalid accepted append acknowledgement; outcome is unknown",
      {
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId: input.flushAttempt.latestEventId,
        latestExternalEventSequence: input.flushAttempt.latestExternalEventSequence,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "payload_too_large") {
    input.instrumentation?.error?.(
      "Disabling durable run mirroring after an oversized event was rejected; " +
        "an event exceeded the durable payload limit despite normalization",
      {
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId: input.flushAttempt.latestEventId,
        latestExternalEventSequence: input.flushAttempt.latestExternalEventSequence,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "auth_rejected") {
    input.instrumentation?.error?.(
      "Disabling durable run mirroring after permanent append authentication rejection",
      {
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId: input.flushAttempt.latestEventId,
        latestExternalEventSequence: input.flushAttempt.latestExternalEventSequence,
      },
    );
    return;
  }

  // The API fenced this worker's generation: the run parked, moved to a newer worker or is
  // being cancelled. The run lives on, so this is a hand-off, not a credential failure.
  if (input.flushAttempt.disableReason === "superseded_generation") {
    input.instrumentation?.warn?.(
      "Stopping durable run mirroring because the API no longer accepts this worker's execution generation",
      {
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId: input.flushAttempt.latestEventId,
        latestExternalEventSequence: input.flushAttempt.latestExternalEventSequence,
      },
    );
    return;
  }

  // The run finished server-side before the mirror
  // drained. Nothing is lost that the runtime can still write, so this is a clean
  // stop, not a failure.
  if (input.flushAttempt.disableReason === "run_terminal") {
    input.instrumentation?.warn?.(
      "Stopping durable run mirroring because the run is already terminal",
      {
        conversationId: input.conversationId,
        runId: input.runId,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "ignorable_append_rejection") {
    input.instrumentation?.warn?.(
      "Disabling durable run mirroring after external append rejection",
      {
        conversationId: input.conversationId,
        runId: input.runId,
      },
    );
    return;
  }

  if (input.flushAttempt.disableReason === "non_appendable") {
    input.instrumentation?.warn?.(
      "Disabling durable run mirroring after cursor mismatch reached a non-appendable run state",
      {
        conversationId: input.conversationId,
        runId: input.runId,
        latestEventId: input.flushAttempt.latestEventId,
        latestExternalEventSequence: input.flushAttempt.latestExternalEventSequence,
      },
    );
  }
}

/** Create hosted conversation run chunk mirror. */
export function createHostedConversationRunChunkMirror(
  input: HostedConversationRunChunkMirrorOptions,
): ConversationRunChunkMirror {
  const batchSize = input.batchSize ?? DEFAULT_HOSTED_CHUNK_MIRROR_BATCH_SIZE;
  const highBacklogEventCount = input.highBacklogEventCount ??
    DEFAULT_HOSTED_CHUNK_MIRROR_HIGH_BACKLOG_EVENT_COUNT;

  return createConversationRunChunkMirror({
    authToken: input.authToken,
    ...(input.getAuthToken ? { getAuthToken: input.getAuthToken } : {}),
    apiUrl: input.apiUrl,
    conversationId: input.conversationId,
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
    maxEventsPerBatch: batchSize,
    maxCursorResyncsPerFlush: DEFAULT_MAX_CURSOR_RESYNCS_PER_FLUSH,
    immediateFlushEventCount: batchSize,
    ...(input.toolCallAdmissions ? { toolCallAdmissions: true } : {}),
    ...(input.runtimeObservations ? { runtimeObservations: true } : {}),
    highBacklogEventCount,
    fetch: input.fetch,
    ...(input.runQueueFlush ? { runQueueFlush: input.runQueueFlush } : {}),
    prepareChunkEvents: ({ chunk, defaultPrepare }) =>
      runHostedChunkMirrorTrace(input.instrumentation, "durable.mirrorChunk", async () => {
        const events = defaultPrepare();
        input.instrumentation?.setTraceAttributes?.({
          "conversation.id": input.conversationId,
          "run.id": input.runId,
          "stream.ui_chunk.type": chunk.type,
          "durable.event_count": events.length,
        });
        input.instrumentation?.debug?.("Durable run mirror processed UI chunk", {
          conversationId: input.conversationId,
          runId: input.runId,
          chunkType: chunk.type,
          durableEventTypes: events.map((event) => event.type),
          durableEventCount: events.length,
        });
        return events;
      }),
    prepareExternalEvents: ({ defaultPrepare }) =>
      runHostedChunkMirrorTrace(input.instrumentation, "durable.mirrorAppendEvents", async () => {
        const events = defaultPrepare();
        input.instrumentation?.setTraceAttributes?.({
          "conversation.id": input.conversationId,
          "run.id": input.runId,
          "durable.event_count": events.length,
        });
        input.instrumentation?.debug?.("Durable run mirror queued external events", {
          conversationId: input.conversationId,
          runId: input.runId,
          durableEventTypes: events.map((event) => event.type),
          durableEventCount: events.length,
        });
        return events;
      }),
    onRetryScheduled: (flushAttempt) => {
      recordHostedChunkMirrorRetryScheduled({
        instrumentation: input.instrumentation,
        conversationId: input.conversationId,
        runId: input.runId,
        flushAttempt,
      });
    },
    onHighBacklog: (backlog) => {
      recordHostedChunkMirrorHighBacklog({
        instrumentation: input.instrumentation,
        conversationId: input.conversationId,
        runId: input.runId,
        backlog,
      });
    },
    onStopped: (flushAttempt) => {
      recordHostedChunkMirrorStopped({
        instrumentation: input.instrumentation,
        conversationId: input.conversationId,
        runId: input.runId,
        flushAttempt,
      });
    },
  });
}
