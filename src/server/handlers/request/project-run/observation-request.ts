/**
 * Authority, transport and deadline of the requests that record a project run.
 *
 * @module server/handlers/request/project-run/observation-request
 */

import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { readOwnDataProperty } from "#veryfront/security/project-locality.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import type {
  RunEgressReply,
  RunEventAppend,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { startRequestTiming } from "#veryfront/platform/compat/http/request-timing.ts";
import { getBaseLogger, serverLogger } from "#veryfront/utils";
import { addActiveSpanEvent } from "#veryfront/observability/tracing/otlp-setup.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  IntrinsicPromise,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import { snapshotRunEgressReply } from "../project-run-cancellation-observer.ts";
import { readProjectExecutionParent } from "../project-run-parent.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";

// Captured before project code runs, which shares these globals.
const IntrinsicReflectApply = Reflect.apply;
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortController = AbortController;
const TaskAbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)!.get!;
const TaskAbort = AbortController.prototype.abort;
const StringToLowerCase = String.prototype.toLowerCase;

const executeLogger = getBaseLogger("SERVER").component("project-run-execute");

export const PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS = 30_000;

export function getProjectRunObservationAbortReason(signal: AbortSignal): unknown {
  return getAbortSignalReason(signal) ??
    new DOMException("This operation was aborted", "AbortError");
}

export async function withProjectRunObservationDeadline<T>(input: {
  abortSignal: AbortSignal;
  timeoutMs: number;
  operationName: "events" | "embedding-contexts" | "schema_snapshot";
  operation: (signal: AbortSignal, timing: ReturnType<typeof startRequestTiming>) => Promise<T>;
}): Promise<T> {
  if (isAbortSignalAborted(input.abortSignal)) {
    throw getProjectRunObservationAbortReason(input.abortSignal);
  }
  const controller = new TaskAbortController();
  const signal = IntrinsicReflectApply(
    TaskAbortControllerSignalGetter,
    controller,
    [],
  ) as AbortSignal;
  const timing = startRequestTiming(signal, input.timeoutMs);
  const timeout = TaskSetTimeout(() => {
    const snapshot = timing.snapshot();
    IntrinsicReflectApply(TaskAbort, controller, [
      new DurableRunEventPersistenceError("Project run observation append timed out"),
    ]);
    executeLogger.warn("Project run observation deadline reached", {
      operation: input.operationName,
      ...snapshot,
    });
  }, input.timeoutMs);
  const forwardAbort = () =>
    IntrinsicReflectApply(TaskAbort, controller, [
      getProjectRunObservationAbortReason(input.abortSignal),
    ]);
  addAbortSignalListenerOnce(input.abortSignal, forwardAbort);
  let rejectAbort: (reason: unknown) => void = () => {};
  const onAbort = () => rejectAbort(getProjectRunObservationAbortReason(signal));
  const aborted = new IntrinsicPromise<never>((_resolve, reject) => {
    rejectAbort = reject;
    addAbortSignalListenerOnce(signal, onAbort);
  });
  try {
    return await new IntrinsicPromise<T>((resolve, reject) => {
      // Observe cancellation before starting work; project code may replace Promise.race.
      void primordialPromiseThen(aborted, resolve, reject);
      void primordialPromiseThen(input.operation(signal, timing), resolve, reject);
    });
  } finally {
    TaskClearTimeout(timeout);
    removeAbortSignalListener(input.abortSignal, forwardAbort);
    removeAbortSignalListener(signal, onAbort);
  }
}

export function createDirectRunEventAppend(
  canonicalRunId: string,
  eventToken: string,
): RunEventAppend {
  const apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
  const transport = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  return async (endpoint, body, signal, digest) =>
    snapshotRunEgressReply(
      await transport(`${apiUrl}/runs/${canonicalRunId}/${endpoint}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${eventToken}`,
          "Content-Type": "application/json",
          ...(digest === undefined
            ? {}
            : { "Idempotency-Key": `project-runtime-observation:${digest}` }),
        },
        body,
        signal,
      }),
    );
}

export function requireProjectRunObservationParent(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
) {
  if (!eventToken) {
    throw ORCHESTRATION_ERROR.create({
      detail: "Project run observation requires run event authority",
    });
  }
  const parent = readProjectExecutionParent(
    eventToken,
    request.runId,
    request.projectId,
  );
  if (
    request.canonicalRunId !== undefined &&
    (IntrinsicReflectApply(StringToLowerCase, request.canonicalRunId, []) as string) !==
      (IntrinsicReflectApply(StringToLowerCase, parent.canonicalRunId, []) as string)
  ) {
    throw ORCHESTRATION_ERROR.create({ detail: "Project run observation authority mismatch" });
  }

  return { ...parent, eventToken };
}

/** Release acknowledgement bodies through operations captured before project code runs. */
export async function cancelAcknowledgementBody({ body }: RunEgressReply): Promise<void> {
  if (body) await cancelPrivateStream(body);
}

const REJECTION_BODY_MAX_BYTES = 4096;
const REJECTION_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
// Platform error codes are upper snake case with at least two words. Requiring the underscore keeps
// out single-token secrets that happen to be upper case, such as a cloud access key id.
const OPERATOR_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const OPERATOR_ERROR_CODE_MAX_LENGTH = 64;

/**
 * Whether an error code may go to operator logs and traces.
 *
 * It checks the shape of the value, not whether it is secret. Lower case, hyphens, dots, colons
 * and slashes are refused, which keeps out host:port values, connection strings and the common
 * API key and token formats, but an upper snake case secret would still pass. It only gates the
 * server-side record. Callers never see the code.
 */
function isOperatorErrorCode(value: unknown): value is string {
  return typeof value === "string" && value.length <= OPERATOR_ERROR_CODE_MAX_LENGTH &&
    testPrivateRegExp(OPERATOR_ERROR_CODE_PATTERN, value);
}

/**
 * Read the machine code of a rejected append, then release the body.
 *
 * Only a short identifier from a bounded prefix of the body is returned, never
 * message text, so the code can name a refusal in an error without carrying
 * request content. Any unreadable or oversized body yields `undefined`.
 */
export async function readRejectionCode(reply: RunEgressReply): Promise<string | undefined> {
  const { body } = reply;
  if (!body) return undefined;
  const reader = getPrivateStreamReader(body);
  try {
    const decoder = createPrivateTextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += privateByteLength(chunk.value);
      if (bytes > REJECTION_BODY_MAX_BYTES) return undefined;
      text += decoder.decode(chunk.value, { stream: true });
    }
    // Read own data properties only: project code may have patched shared
    // prototypes, and an inherited getter must never see the parsed body.
    const parsed: unknown = privateJsonParse(text + decoder.decode());
    const flat = readOwnDataProperty(parsed, "code");
    const code = typeof flat === "string"
      ? flat
      : readOwnDataProperty(readOwnDataProperty(parsed, "error"), "code");
    return typeof code === "string" && testPrivateRegExp(REJECTION_CODE_PATTERN, code)
      ? code
      : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The body is already closed.
    }
    reader.releaseLock();
  }
}

/**
 * A run failure observed without a public cause reaches the caller as a generic message only.
 * Operators get the original code, when it passes the strict check, in the log and on the active
 * span. A value that fails the check is dropped, never logged.
 */
export function recordGenericObservationFailureCode(code: unknown): void {
  if (!isOperatorErrorCode(code)) return;
  serverLogger.warn("[project-run-execute] Observed run failure reported as a generic failure", {
    errorCode: code,
  });
  addActiveSpanEvent("project_run.observation_failure", { "error.code": code });
}
