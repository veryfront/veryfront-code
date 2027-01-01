import {
  readRunReply,
  type RunEgressReply,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import {
  buildConversationRunEventBatches,
  MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
} from "#veryfront/agent/conversation/run-event-limits.ts";
import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  primordialArrayPush,
  primordialArraySlice,
  primordialArrayValues,
} from "#veryfront/platform/compat/primordials/array.ts";
import {
  IntrinsicPromise,
  primordialPromiseCatch,
  primordialPromiseResolve,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { selectRunEventAppendEndpoint } from "#veryfront/runtime/embedding-model-call-context.ts";
import type { AgentRunModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import { serverLogger } from "#veryfront/utils";
import { computeHash as computeObservationHash } from "#veryfront/utils/hash-utils.ts";
import { isRecord } from "./execute-request.ts";
import type { ProjectRunObservationEvent } from "./observation-events.ts";
import { validateProjectRunObservationReceipt } from "./observation-receipts.ts";
import {
  cancelAcknowledgementBody,
  getProjectRunObservationAbortReason,
  PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
  readRejectionCode,
  withProjectRunObservationDeadline,
} from "./observation-request.ts";
import type {
  ProjectRunObservationMirror,
  ProjectRunObservationMirrorInput,
} from "./runtime-observations.ts";
import { sleepUntilAborted } from "./workflow-polling.ts";

/** Captured before project code runs, which may replace the globals. */
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortSignalAny = AbortSignal.any;
const ReflectApply = Reflect.apply;
const IntrinsicReflectApply = Reflect.apply;
const NumberIsSafeInteger = Number.isSafeInteger;
const StringSlice = String.prototype.slice;
const StringToLowerCase = String.prototype.toLowerCase;

/**
 * The Idempotency-Key makes it safe to retry a dropped connection without
 * appending twice. Both the attempt count and the append deadline bound retries.
 */
const PROJECT_RUN_OBSERVATION_APPEND_ATTEMPTS = 3;
const PROJECT_RUN_OBSERVATION_APPEND_RETRY_BASE_MS = 250;
const PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT = 100;
const PROJECT_RUN_OBSERVATION_FLUSH_DELAY_MS = 50;
const PROJECT_RUN_OBSERVATION_MAX_QUEUED_EVENT_COUNT = 300;

function projectRunObservationBatchRequiresCursor(
  events: readonly Record<string, unknown>[],
): boolean {
  for (const event of primordialArrayValues(events)) {
    if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") return true;
  }
  return false;
}

/**
 * Rejections that say the writer may no longer append to this run. They stay
 * fatal even for advisory events; any other failed advisory append is dropped.
 */
function isProjectRunObservationTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 520;
}

/** Waits before the next append attempt; an abort ends the wait at once and is thrown. */
async function waitForProjectRunObservationRetry(
  attempt: number,
  signal: AbortSignal,
): Promise<void> {
  const ms = PROJECT_RUN_OBSERVATION_APPEND_RETRY_BASE_MS * 2 ** (attempt - 1);
  await sleepUntilAborted(
    (delay) => new IntrinsicPromise<void>((resolve) => void TaskSetTimeout(resolve, delay)),
    ms,
    [signal],
  );
  if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
}

function isProjectRunObservationAuthorityRejection(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 409;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && NumberIsSafeInteger(value) && value > 0;
}

function snapshotProjectRunObservationEvent(
  event: Record<string, unknown>,
): ProjectRunObservationEvent {
  const encoded = privateJsonStringify(
    event,
    null,
    undefined,
    MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  );
  if (typeof encoded !== "string") {
    throw new DurableRunEventPersistenceError("Project run observation event is invalid");
  }
  const snapshot: unknown = privateJsonParse(encoded);
  if (!isRecord(snapshot) || typeof snapshot.type !== "string") {
    throw new DurableRunEventPersistenceError("Project run observation event is invalid");
  }
  return { ...snapshot, type: snapshot.type };
}

type ProjectRunStepObservation = {
  kind: "step_started" | "step_ended";
  step_id: string;
  event_index: number;
};

function encodeObservationJson(value: unknown): string | undefined {
  return privateJsonStringify(
    value,
    null,
    undefined,
    MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  );
}

function projectRunRuntimeObservations(
  executionEntryOccurrenceId: string | undefined,
  stepObservation: ProjectRunStepObservation | undefined,
): Record<string, unknown> {
  if (!executionEntryOccurrenceId && !stepObservation) return {};
  return {
    runtime_observations: {
      version: 1,
      observations: stepObservation ? [stepObservation] : [{
        kind: "execution_entry",
        occurrence_id: executionEntryOccurrenceId,
        event_index: 0,
      }],
    },
  };
}

/**
 * The logical payload keys the append; the sent body adds the cursor when the
 * batch needs one (`expectedPreviousEventId` is set).
 */
function encodeProjectRunObservationAppend(
  events: Record<string, unknown>[],
  expectedPreviousEventId: number | undefined,
  executionEntryOccurrenceId: string | undefined,
  stepObservation: ProjectRunStepObservation | undefined,
): { encodedLogicalPayload: string; encodedBody: string } {
  const logicalPayload = {
    events,
    ...projectRunRuntimeObservations(executionEntryOccurrenceId, stepObservation),
  };
  const encodedLogicalPayload = encodeObservationJson(logicalPayload);
  const encodedBody = expectedPreviousEventId === undefined
    ? encodedLogicalPayload
    : encodeObservationJson({
      expected_previous_event_id: expectedPreviousEventId,
      ...logicalPayload,
    });
  if (typeof encodedLogicalPayload !== "string" || typeof encodedBody !== "string") {
    throw new DurableRunEventPersistenceError(
      "Project run observation append body is invalid",
    );
  }
  return { encodedLogicalPayload, encodedBody };
}

function withCallerSignal(signal: AbortSignal, callerSignal: AbortSignal | undefined): AbortSignal {
  if (!callerSignal) return signal;
  return ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, callerSignal]]) as AbortSignal;
}

function snapshotProjectRunObservationEvents(
  events: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const snapshots: Record<string, unknown>[] = [];
  for (const event of primordialArrayValues(events)) {
    primordialArrayPush(snapshots, snapshotProjectRunObservationEvent(event));
  }
  return snapshots;
}

export function createProjectRunObservationMirror(
  input: ProjectRunObservationMirrorInput,
): ProjectRunObservationMirror {
  let latestEventId = 0;
  let disabled = false;
  let advisoryLaneClosed = false;
  let appendOrdinal = 0;
  let pendingEvents: Record<string, unknown>[] = [];
  let appendQueue: Promise<void> = primordialPromiseResolve(undefined);
  let appendFailure: unknown;
  let scheduledAppendCount = 0;
  let queuedEventCount = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const modelCallCaptureReceipts = createPrivateMap<
    string,
    AgentRunModelCallCaptureReceipt
  >();
  const append = async (
    events: Record<string, unknown>[],
    executionEntryOccurrenceId?: string,
    stepObservation?: ProjectRunStepObservation,
    advisory?: { rejectedStatus?: number },
    callerSignal?: AbortSignal,
  ) => {
    if (disabled || events.length === 0) return;
    // An advisory batch may be lost without losing the lane, unless the rejection
    // says this writer no longer holds authority over the run.
    let fatal = advisory === undefined;
    // Classify a rejection from its status alone, before any body is read, so a
    // writer whose authority was refused is disabled even if the body stalls.
    function markAppendRejected(status: number): void {
      if (advisory) advisory.rejectedStatus = status;
      if (isProjectRunObservationAuthorityRejection(status)) fatal = true;
      if (fatal) disabled = true;
    }
    function rejectAppend(status: number, code?: string): never {
      const suffix = code ? `: ${code}` : "";
      throw new DurableRunEventPersistenceError(
        `Project run observation append failed (${status})${suffix}`,
      );
    }

    const ordinal = ++appendOrdinal;
    const requiresCursor = projectRunObservationBatchRequiresCursor(events);
    if (requiresCursor && latestEventId <= 0) {
      disabled = true;
      throw new DurableRunEventPersistenceError(
        "Project run observation append cursor is unavailable",
      );
    }
    let body: unknown;
    try {
      const endpoint = selectRunEventAppendEndpoint(events);
      const { encodedLogicalPayload, encodedBody } = encodeProjectRunObservationAppend(
        events,
        requiresCursor ? latestEventId : undefined,
        executionEntryOccurrenceId,
        stepObservation,
      );
      // Hash the logical event payload, not the cursor wrapper; fresh model facts never reuse an old key.
      const scopeHash = await computeObservationHash(privateJsonStringify([
        "project-runtime-observation-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
        ordinal,
      ]));
      const payloadHash = await computeObservationHash(encodedLogicalPayload);
      const digest = await computeObservationHash(`${scopeHash}:${payloadHash}`);
      body = await withProjectRunObservationDeadline({
        operationName: endpoint,
        abortSignal: withCallerSignal(input.abortSignal, callerSignal),
        timeoutMs: input.timeoutMs ?? PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
        operation: async (signal, timing) => {
          let response: RunEgressReply | undefined;
          for (let attempt = 1;; attempt++) {
            const last = attempt >= PROJECT_RUN_OBSERVATION_APPEND_ATTEMPTS;
            try {
              // Every attempt sends the same body under the same Idempotency-Key.
              response = await input.send(endpoint, encodedBody, signal, digest);
            } catch (error) {
              // A network error may be retried; an abort or the deadline never is.
              if (last || isAbortSignalAborted(signal)) throw error;
              timing.retryWait();
              await waitForProjectRunObservationRetry(attempt, signal);
              continue;
            }
            if (response.status >= 200 && response.status < 300) break;
            if (last || !isProjectRunObservationTransientStatus(response.status)) {
              markAppendRejected(response.status);
              rejectAppend(response.status, await readRejectionCode(response));
            }
            await cancelAcknowledgementBody(response);
            timing.retryWait();
            await waitForProjectRunObservationRetry(attempt, signal);
          }
          // An accepted append must still describe this run, advisory or not.
          fatal = true;
          const body = await readRunReply(response);
          if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
          return body;
        },
      });
      const receipt = validateProjectRunObservationReceipt(
        input,
        endpoint,
        events,
        body,
        modelCallCaptureReceipts,
      );
      if (isAbortSignalAborted(input.abortSignal)) {
        throw getProjectRunObservationAbortReason(input.abortSignal);
      }
      if (callerSignal && isAbortSignalAborted(callerSignal)) {
        throw getProjectRunObservationAbortReason(callerSignal);
      }
      if (isPositiveSafeInteger(receipt.latest_event_id)) {
        latestEventId = receipt.latest_event_id;
      } else if (requiresCursor) {
        throw new DurableRunEventPersistenceError(
          "Project run observation append receipt cursor is invalid",
        );
      }
    } catch (error) {
      if (fatal || isAbortSignalAborted(input.abortSignal)) disabled = true;
      throw error;
    }
  };
  const appendAdvisory = async (event: Record<string, unknown>) => {
    if (advisoryLaneClosed) return;
    const attempt: { rejectedStatus?: number } = {};
    try {
      await append([snapshotProjectRunObservationEvent(event)], undefined, undefined, attempt);
    } catch (error) {
      if (disabled) throw error;
      // Stop offering advisory events; each further attempt would hold the
      // mandatory queue behind a write that is already known to fail.
      advisoryLaneClosed = true;
      serverLogger.warn(
        "[project-run-execute] Advisory run event was not recorded; continuing without it",
        {
          runId: input.runId,
          error: telemetryErrorType(error),
          // The response status tells a rejected write from one that never arrived.
          ...(attempt.rejectedStatus === undefined ? {} : { status: attempt.rejectedStatus }),
        },
      );
    }
  };
  const scheduleAppend = (events: Record<string, unknown>[], callerSignal?: AbortSignal) => {
    if (disabled || events.length === 0) return;
    clearFlushTimer();
    scheduledAppendCount++;
    queuedEventCount += events.length;
    appendQueue = primordialPromiseThen(
      appendQueue,
      async () => {
        try {
          await append(events, undefined, undefined, undefined, callerSignal);
        } finally {
          scheduledAppendCount--;
          queuedEventCount -= events.length;
        }
      },
      (error) => {
        scheduledAppendCount--;
        queuedEventCount -= events.length;
        throw error;
      },
    );
    void primordialPromiseCatch(appendQueue, (error) => {
      disabled = true;
      appendFailure ??= error;
    });
  };
  const startFlushTimer = () => {
    if (disabled || flushTimer !== undefined || pendingEvents.length === 0) return;
    flushTimer = TaskSetTimeout(() => {
      flushTimer = undefined;
      schedulePendingBatches(true);
    }, PROJECT_RUN_OBSERVATION_FLUSH_DELAY_MS);
  };
  const clearFlushTimer = () => {
    if (flushTimer === undefined) return;
    TaskClearTimeout(flushTimer);
    flushTimer = undefined;
  };
  const schedulePendingBatches = (flushAll: boolean) => {
    if (flushAll) clearFlushTimer();
    let scheduledEventCount = 0;
    for (
      const batch of primordialArrayValues(
        buildConversationRunEventBatches({
          events: pendingEvents,
          maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
        }),
      )
    ) {
      const isTailBatch = scheduledEventCount + batch.length === pendingEvents.length;
      if (
        !flushAll && isTailBatch &&
        batch.length < PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT
      ) break;
      scheduleAppend(batch);
      scheduledEventCount += batch.length;
    }
    if (scheduledEventCount > 0) {
      pendingEvents = primordialArraySlice(pendingEvents, scheduledEventCount);
    }
    if (!flushAll) startFlushTimer();
  };
  const appendPrivateBatches = async (
    snapshots: Record<string, unknown>[],
    callerSignal: AbortSignal | undefined,
  ) => {
    // Reserve the private batch synchronously, before another producer can
    // add public observations. It never shares the pending public buffer.
    schedulePendingBatches(true);
    for (
      const batch of primordialArrayValues(buildConversationRunEventBatches({
        events: snapshots,
        maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
      }))
    ) scheduleAppend(batch, callerSignal);
    await appendQueue;
    if (appendFailure !== undefined) throw appendFailure;
  };
  return {
    appendEvents: async (events, options) => {
      if (options?.abortSignal && isAbortSignalAborted(options.abortSignal)) {
        throw getProjectRunObservationAbortReason(options.abortSignal);
      }
      if (appendFailure !== undefined) throw appendFailure;
      if (disabled || events.length === 0) return;
      const snapshots = snapshotProjectRunObservationEvents(events);
      if (selectRunEventAppendEndpoint(snapshots) === "embedding-contexts") {
        await appendPrivateBatches(snapshots, options?.abortSignal);
        return;
      }
      for (
        const batch of primordialArrayValues(
          buildConversationRunEventBatches({
            events: snapshots,
            maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
          }),
        )
      ) {
        for (const event of primordialArrayValues(batch)) primordialArrayPush(pendingEvents, event);
        schedulePendingBatches(false);
        if (queuedEventCount >= PROJECT_RUN_OBSERVATION_MAX_QUEUED_EVENT_COUNT) {
          try {
            await appendQueue;
          } catch (error) {
            disabled = true;
            appendFailure ??= error;
            throw error;
          }
        }
      }
      if (appendFailure !== undefined) throw appendFailure;
    },
    appendAdvisoryEvent: async (event) => {
      if (appendFailure !== undefined) throw appendFailure;
      if (disabled) {
        throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
      }
      // Ordered behind earlier appends so the mirror's cursor stays coherent.
      scheduledAppendCount++;
      const attempt = primordialPromiseThen(
        appendQueue,
        async () => {
          try {
            await appendAdvisory(event);
          } finally {
            scheduledAppendCount--;
          }
        },
        (error) => {
          scheduledAppendCount--;
          throw error;
        },
      );
      appendQueue = attempt;
      void primordialPromiseCatch(attempt, (error) => {
        disabled = true;
        appendFailure ??= error;
      });
      await attempt;
    },
    appendTaskStep: async (started, success) => {
      if (disabled) {
        throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
      }
      const failure = input.stepName === "tool" ? "Tool execution failed" : "Task execution failed";
      // Same signed attempt replays the same source identity; retries have distinct attempt IDs.
      const hash = await computeObservationHash(privateJsonStringify([
        "project-task-step-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
      ]));
      const segment = (start: number, end: number) =>
        IntrinsicReflectApply(StringSlice, hash, [start, end]) as string;
      const stepId = `${segment(0, 8)}-${segment(8, 12)}-8${segment(13, 16)}-8${segment(17, 20)}-${
        segment(20, 32)
      }`;
      await append(
        [{
          type: started ? "STEP_STARTED" : "STEP_FINISHED",
          stepId,
          stepName: input.stepName,
          ...(!started
            ? {
              status: success ? "completed" : "failed",
              exitCode: success ? 0 : 1,
              errorMessage: success ? null : failure,
            }
            : {}),
        }],
        undefined,
        { kind: started ? "step_started" : "step_ended", step_id: stepId, event_index: 0 },
      );
    },
    appendExecutionEntry: async () => {
      // A redelivered trusted attempt records the same logical entry and exact payload.
      const hash = await computeObservationHash(privateJsonStringify([
        "project-runtime-execution-entry-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
      ]));
      const segment = (start: number, end: number) =>
        IntrinsicReflectApply(StringSlice, hash, [start, end]) as string;
      const occurrenceId = `${segment(0, 8)}-${segment(8, 12)}-8${segment(13, 16)}-8${
        segment(17, 20)
      }-${segment(20, 32)}`;
      await append([{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "runtime_context",
        value: { runId: input.runId },
      }], occurrenceId);
    },
    handleChunk: async () => {},
    takeModelCallCaptureReceipt(modelCallId) {
      const key = IntrinsicReflectApply(StringToLowerCase, modelCallId, []) as string;
      const receipt = modelCallCaptureReceipts.get(key);
      if (receipt) modelCallCaptureReceipts.delete(key);
      return receipt;
    },
    async flush() {
      for (;;) {
        schedulePendingBatches(true);
        const queue = appendQueue;
        try {
          await queue;
        } catch (error) {
          disabled = true;
          appendFailure ??= error;
          throw error;
        }
        if (pendingEvents.length === 0 && scheduledAppendCount === 0 && appendQueue === queue) {
          break;
        }
      }
      return {
        disabled,
        latestEventId,
        latestExternalEventSequence: 0,
        inFlight: scheduledAppendCount > 0,
        pendingEventCount: pendingEvents.length,
        hasFlushTimer: flushTimer !== undefined,
        hasRetryTimer: false,
        consecutiveFailures: 0,
      };
    },
    getSnapshot() {
      return {
        disabled,
        latestEventId,
        latestExternalEventSequence: 0,
        inFlight: scheduledAppendCount > 0,
        pendingEventCount: pendingEvents.length,
        hasFlushTimer: flushTimer !== undefined,
        hasRetryTimer: false,
        consecutiveFailures: 0,
      };
    },
    dispose() {
      clearFlushTimer();
      disabled = true;
    },
  };
}
