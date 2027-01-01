import {
  readRunReply,
  type RunEgressReply,
  type RunStopTransport,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { getRequestTransportLifetime } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import {
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import {
  primordialPromiseResolve,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { serverLogger } from "#veryfront/utils";
import {
  observeProjectRunCancellation,
  readCancellationRequested,
} from "../project-run-cancellation-observer.ts";
import { isRecord } from "./execute-request.ts";
import { cancelAcknowledgementBody } from "./observation-request.ts";
import { sleepUntilAborted } from "./workflow-polling.ts";

const TaskError = Error;
const TaskAbortSignalAny = AbortSignal.any;
const RunStopTimeout = AbortSignal.timeout;
const RunStopAddListener = EventTarget.prototype.addEventListener;
const RunStopObserverNow = Date.now;
const ReflectApply = Reflect.apply;
const ObjectHasOwn = Object.hasOwn;
const readRequestSignal = captureInheritedGetter<AbortSignal>(
  Request.prototype,
  "signal",
  "Request",
);
const WORKFLOW_PAUSE_ACK_ATTEMPTS = 3;
const WORKFLOW_PAUSE_ACK_RETRY_MS = 100;
/** One pause-ack request; the run waits for the answer at its boundary. */
const WORKFLOW_PAUSE_ACK_TIMEOUT_MS = 2_000;

/** Independent evidence of a settled execution, never evidence from abort alone. */
export function createRunStopAcknowledger(
  req: Request,
  runId: string,
  stop: RunStopTransport | undefined,
  executionSignal?: AbortSignal,
  afterAcknowledged?: () => Promise<void>,
  onCancellationRequested?: () => void,
): {
  acknowledge: (recheckCancellation?: boolean) => Promise<void>;
  startObserver: () => boolean;
  disposeObserver: () => void;
} | undefined {
  if (!stop) return undefined;
  const { expiresAt, readStatus, acknowledgeCancellation } = stop;
  let observerStarted = false;
  let observerDisposed = false;
  let stopObservation = () => {};
  const disposeObserver = () => {
    observerDisposed = true;
    stopObservation();
  };
  const startObserver = () => {
    if (observerStarted || observerDisposed) return false;
    observerStarted = true;
    if (onCancellationRequested && expiresAt !== undefined && expiresAt > RunStopObserverNow()) {
      stopObservation = observeProjectRunCancellation({
        readStatus,
        expiresAt,
        onStopRequested: () => {
          // Canonical cancellation survives completed HTTP transport. It is still not
          // settlement evidence: acknowledge() must follow the actual callback stop.
          cancellationObserved = true;
          onCancellationRequested();
        },
      });
      return true;
    }
    return false;
  };
  const lifetime = getRequestTransportLifetime(req);
  const signal = executionSignal ?? lifetime?.signal ??
    readRequestSignal(req);
  let stopped = false;
  let cancellationObserved = isAbortSignalAborted(signal);
  let acknowledgement: Promise<void> | undefined;
  let settlementObservation: Promise<void> | undefined;
  const observeSettledCancellation = async () => {
    if (cancellationObserved || expiresAt === undefined || expiresAt <= RunStopObserverNow()) {
      return;
    }
    try {
      const signal = ReflectApply(RunStopTimeout, AbortSignal, [1_000]) as AbortSignal;
      const response = await readStatus(signal);
      if (response.status !== 200 || !response.body) {
        await cancelAcknowledgementBody(response);
        return;
      }
      if (
        await readCancellationRequested(response.body, signal) &&
        expiresAt > RunStopObserverNow() && !isAbortSignalAborted(signal)
      ) cancellationObserved = true;
    } catch {
      // An unavailable or refused observation cannot establish cancellation.
    }
  };
  const reconcile = (): Promise<void> => {
    if (!stopped || !cancellationObserved) return primordialPromiseResolve(undefined);
    acknowledgement ??= sendAcknowledgement();
    return acknowledgement;
  };
  const observeCancellation = () => {
    if (!isAbortSignalAborted(signal)) return;
    cancellationObserved = true;
    removeAbortSignalListener(signal, observeCancellation);
    void reconcile();
  };
  ReflectApply(RunStopAddListener, signal, ["abort", observeCancellation]);
  if (isAbortSignalAborted(signal)) observeCancellation();
  const finishResponse = () => {
    // Completion retires observation, not pending positive settlement evidence.
    if (isAbortSignalAborted(signal)) observeCancellation();
    removeAbortSignalListener(signal, observeCancellation);
  };
  if (lifetime?.completed) {
    void primordialPromiseThen(lifetime.completed, finishResponse, finishResponse);
  }
  async function sendAcknowledgement(): Promise<void> {
    try {
      // Execution's signal is already aborted; this request owns its deadline.
      const response = await acknowledgeCancellation(
        ReflectApply(RunStopTimeout, AbortSignal, [10_000]),
      );
      await cancelAcknowledgementBody(response);
      if (response.status < 200 || response.status >= 300) {
        throw new TaskError("Run stop acknowledgement rejected");
      }
      try {
        await afterAcknowledged?.();
      } catch {
        serverLogger.warn(
          "[project-run-execute] Runtime ownership probe failed after stop acknowledgement",
          {
            runId,
          },
        );
      }
    } catch {
      // Best effort. Missing acknowledgement remains unconfirmed in the API.
      serverLogger.warn("[project-run-execute] Could not acknowledge stopped execution", { runId });
    }
  }
  return {
    startObserver,
    disposeObserver,
    acknowledge: async (recheckCancellation = false) => {
      stopped = true;
      // A child can report cancellation before the parent's transport is aborted.
      // Failed attempts spend up to one extra second checking for a committed stop.
      if (recheckCancellation) {
        settlementObservation ??= observeSettledCancellation();
        await settlementObservation;
      }
      return reconcile();
    },
  };
}

async function rejectRunPauseAcknowledgement(
  response: RunEgressReply,
  status: number,
  runId: string,
): Promise<boolean | undefined> {
  if (status === 401 || status === 403 || status === 404) {
    serverLogger.warn(
      "[project-run-execute] Pause acknowledgement was rejected; holding the boundary",
      {
        runId,
        status,
      },
    );
    await cancelAcknowledgementBody(response);
    return true;
  }
  await cancelAcknowledgementBody(response);
  return undefined;
}

function isRunPauseAcknowledgementBody(
  status: number,
  body: unknown,
): body is Record<string, unknown> & { stop: boolean } {
  return status === 200 && isRecord(body) && ObjectHasOwn(body, "stop") &&
    typeof body.stop === "boolean";
}

async function readRunPauseAcknowledgement(
  response: RunEgressReply,
  runId: string,
  afterPauseAcknowledged: (() => Promise<void>) | undefined,
): Promise<boolean | undefined | "retry"> {
  const { status } = response;
  if (status < 500) {
    if (response.status < 200 || response.status >= 300) {
      return await rejectRunPauseAcknowledgement(response, status, runId);
    }
    const body: unknown = await readRunReply(response);
    if (isRunPauseAcknowledgementBody(status, body)) {
      // Only the actual successful server acknowledgement may trigger the probe.
      // Conservative stop decisions after rejection or cancellation are not pause evidence.
      if (body.stop) {
        try {
          await afterPauseAcknowledged?.();
        } catch {
          // Diagnostic probe failures must not change the server acknowledgement decision.
        }
      }
      return body.stop;
    }
  }
  await cancelAcknowledgementBody(response);
  return "retry";
}

/**
 * Ask the control plane whether this attempt should stop at a safe boundary.
 * A `{ "stop": true }` reply means the API confirmed a requested pause for this
 * attempt, or the attempt no longer holds the run. The call is idempotent, so a
 * transport error or 5xx is retried a few times and then answers `undefined`.
 * Permanent 401/403/404 rejections hold immediately. Other unknown and malformed
 * replies never authorize continuation.
 */
export function createRunPauseAcknowledger(
  req: Request,
  runId: string,
  stop: RunStopTransport | undefined,
  sleep: (ms: number) => Promise<void>,
  afterPauseAcknowledged?: () => Promise<void>,
): ((decisionStopped?: AbortSignal) => Promise<boolean | undefined>) | undefined {
  if (!stop) return undefined;
  const { acknowledgePause } = stop;
  // Captured before project code runs, so a replaced `Request.prototype.signal` getter cannot
  // throw from or forge the acknowledgement.
  const signal = readRequestSignal(req);
  return async (decisionStopped) => {
    const requestStopped = decisionStopped
      ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, decisionStopped]]) as AbortSignal
      : signal;
    for (let attempt = 1;; attempt++) {
      if (isAbortSignalAborted(requestStopped)) return true;
      try {
        // A cancelled request stops waiting for the answer at once.
        const response = await acknowledgePause(ReflectApply(TaskAbortSignalAny, AbortSignal, [[
          requestStopped,
          ReflectApply(RunStopTimeout, AbortSignal, [WORKFLOW_PAUSE_ACK_TIMEOUT_MS]),
        ]]));
        const decision = await readRunPauseAcknowledgement(response, runId, afterPauseAcknowledged);
        if (decision !== "retry") return decision;
      } catch {
        // A transport failure or unreadable reply is retried like a 5xx.
      }
      // A cancelled request stops at this boundary; the cancellation then ends the run.
      if (isAbortSignalAborted(requestStopped)) return true;
      if (attempt >= WORKFLOW_PAUSE_ACK_ATTEMPTS) {
        serverLogger.warn("[project-run-execute] Could not read the pause acknowledgement", {
          runId,
        });
        return undefined;
      }
      await sleepUntilAborted(sleep, WORKFLOW_PAUSE_ACK_RETRY_MS, [requestStopped]);
    }
  };
}
