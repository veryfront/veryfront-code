/**
 * Host side of one API route request whose response body may be streamed.
 *
 * A worker answers a route either with one whole result, or with a response
 * head followed by body frames. Frames are sent one at a time, each under a
 * credit the host grants when its consumer has room, so a slow reader slows
 * the route down instead of filling host memory. The stream ends with an end
 * message, an error message, or the worker's answer to a cancellation.
 *
 * This class keeps the state of that exchange for one request and enforces
 * the stream limits. The owning `ProjectWorker` routes worker messages to it
 * and supplies the worker-level actions through {@link RouteRequestHost}.
 *
 * @module security/sandbox/route-request-stream
 */

import { deserializeWorkerError } from "./worker-error-boundary.ts";
import {
  MAX_WORKER_ROUTE_STREAM_FRAME_BYTES,
  type RouteStreamBreach,
  type RouteStreamLimits,
  type SerializedError,
  type WorkerRouteCancel,
  type WorkerRouteStreamCompletion,
  type WorkerRouteStreamCredit,
  type WorkerRouteStreamResponse,
} from "./worker-types.ts";

/** Worker-level actions a route request needs from the worker that runs it. */
export interface RouteRequestHost {
  /** Post a control message to the worker. Throws when the channel is gone. */
  post(message: WorkerRouteStreamCredit | WorkerRouteCancel): void;
  /** Copy an untrusted frame into a host-owned array. Throws when it is not one. */
  copyFrame(value: unknown): Uint8Array;
  /** Resolve the request's `execute` call with the streamed response. */
  resolve(response: WorkerRouteStreamResponse): void;
  /** Reject the request's `execute` call. */
  reject(error: Error): void;
  /** Stop counting the request as pending. Ends its host service work. */
  release(): void;
  /** Stop the worker because it broke the protocol. */
  fail(reason: string): void;
  /** Replace the worker for a passed limit. Returns the error the request ends with. */
  breach(kind: RouteStreamBreach): Error;
  /** The request is cancelled, but its project code still runs. */
  linger(): void;
}

/** Messages that end a route request, whichever way it was answered. */
const TERMINAL_TYPES: ReadonlySet<string> = new Set([
  "result",
  "error",
  "agent-handoff",
  "work-result",
  "prepared-module-capacity",
  "route-stream-end",
  "route-stream-error",
  "route-cancelled",
]);

/** Whether a message type belongs to the streamed response protocol. */
export function isRouteStreamMessageType(type: string): boolean {
  return type.startsWith("route-stream-") || type === "route-cancelled";
}

/** Read an own data property without running an accessor. */
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function isSerializedError(value: unknown): value is SerializedError {
  return typeof field(value, "name") === "string" && typeof field(value, "message") === "string";
}

function completionOf(message: unknown): WorkerRouteStreamCompletion {
  const traceRecords = field(message, "traceRecords");
  return typeof traceRecords === "string" ? { traceRecords } : {};
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason ?? "Request cancelled"));
}

export class RouteRequestStream {
  private readonly id: string;
  private readonly limits: RouteStreamLimits;
  private readonly host: RouteRequestHost;
  private readonly completion = Promise.withResolvers<WorkerRouteStreamCompletion>();
  private phase: "head" | "body" | "done" = "head";
  /** Set once the request was cancelled; the worker's answer is awaited. */
  private cancelReason: Error | undefined;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** Sequence of the next frame, which is also the sequence of the end. */
  private expectedSequence = 0;
  private creditOutstanding = false;
  private bodyBytes = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private totalTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly detachSignal: () => void;

  constructor(id: string, limits: RouteStreamLimits, host: RouteRequestHost, signal?: AbortSignal) {
    this.id = id;
    this.limits = limits;
    this.host = host;
    if (!signal) {
      this.detachSignal = () => {};
      return;
    }
    const onAbort = () => this.cancel(toError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    this.detachSignal = () => signal.removeEventListener("abort", onAbort);
  }

  get isCancelled(): boolean {
    return this.cancelReason !== undefined;
  }

  /**
   * Take one worker message addressed to this request. Returns false for a
   * message of the buffered protocol (a whole result, an error, a handoff)
   * that arrives before any head, which the worker handles as before.
   */
  accept(type: string, message: unknown): boolean {
    if (this.cancelReason) {
      this.acceptWhileCancelling(type, message);
      return true;
    }
    if (this.phase === "head") {
      if (type !== "route-stream-head") return false;
      this.openBody(message);
      return true;
    }
    this.acceptBodyMessage(type, message);
    return true;
  }

  /** Stop the request: on client disconnect, or when the body is cancelled. */
  cancel(reason: Error): void {
    if (this.phase === "done" || this.cancelReason) return;
    this.cancelReason = reason;
    clearTimeout(this.idleTimer);
    clearTimeout(this.totalTimer);
    this.graceTimer = setTimeout(() => this.breach("cancel"), this.limits.streamCancelGraceMs);
    // A no-op when the consumer cancelled the body itself.
    if (this.phase === "body") this.controller?.error(reason);
    try {
      this.host.post({ type: "route-cancel", id: this.id });
    } catch {
      this.host.fail("Worker control channel failed");
    }
  }

  /** End a streamed body because its worker stopped. The caller releases the request. */
  fail(error: Error): void {
    if (this.phase === "done") return;
    this.settle();
    this.controller?.error(error);
    this.completion.resolve({});
  }

  /** Clear timers and listeners. Called whenever the request stops being pending. */
  dispose(): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.totalTimer);
    clearTimeout(this.graceTimer);
    this.detachSignal();
  }

  private settle(): void {
    this.phase = "done";
    this.dispose();
  }

  private openBody(message: unknown): void {
    const response = field(message, "response");
    const status = field(response, "status");
    const statusText = field(response, "statusText");
    const headers = field(response, "headers");
    if (typeof status !== "number" || typeof statusText !== "string" || !Array.isArray(headers)) {
      this.host.fail("Worker returned an invalid response head");
      return;
    }
    this.phase = "body";
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      pull: () => this.grantCredit(),
      cancel: (reason) => this.cancel(toError(reason)),
    }, { highWaterMark: 1 });
    this.totalTimer = setTimeout(() => this.breach("total"), this.limits.streamTotalTimeoutMs);
    this.host.resolve({
      type: "route-stream",
      id: this.id,
      response: { status, statusText, headers, body },
      completion: this.completion.promise,
    });
  }

  /** Ask for the next frame once the consumer has room for it. */
  private grantCredit(): void {
    if (this.phase !== "body" || this.cancelReason || this.creditOutstanding) return;
    if ((this.controller?.desiredSize ?? 0) <= 0) return;
    this.creditOutstanding = true;
    this.idleTimer = setTimeout(() => this.breach("idle"), this.limits.streamIdleTimeoutMs);
    try {
      this.host.post({ type: "route-stream-credit", id: this.id, sequence: this.expectedSequence });
    } catch {
      this.host.fail("Worker control channel failed");
    }
  }

  private acceptBodyMessage(type: string, message: unknown): void {
    if (type === "route-stream-error") {
      this.acceptWorkerError(message);
      return;
    }
    if (
      (type !== "route-stream-frame" && type !== "route-stream-end") ||
      !this.creditOutstanding ||
      field(message, "sequence") !== this.expectedSequence
    ) {
      this.host.fail("Worker sent an out-of-order response stream message");
      return;
    }
    clearTimeout(this.idleTimer);
    this.creditOutstanding = false;
    if (type === "route-stream-frame") {
      this.acceptFrame(message);
      return;
    }
    this.settle();
    this.controller?.close();
    this.completion.resolve(completionOf(message));
    this.host.release();
  }

  private acceptFrame(message: unknown): void {
    let chunk: Uint8Array;
    try {
      chunk = this.host.copyFrame(field(message, "chunk"));
    } catch {
      this.host.fail("Worker returned an unsafe response stream frame");
      return;
    }
    if (chunk.byteLength === 0 || chunk.byteLength > MAX_WORKER_ROUTE_STREAM_FRAME_BYTES) {
      this.host.fail("Worker returned an invalid response stream frame size");
      return;
    }
    if (chunk.byteLength > this.limits.maxStreamedResponseBytes - this.bodyBytes) {
      this.breach("bytes");
      return;
    }
    this.bodyBytes += chunk.byteLength;
    this.expectedSequence++;
    this.controller?.enqueue(chunk);
    this.grantCredit();
  }

  private acceptWorkerError(message: unknown): void {
    const error = field(message, "error");
    if (!isSerializedError(error)) {
      this.host.fail("Worker returned an invalid response stream error");
      return;
    }
    this.settle();
    this.controller?.error(deserializeWorkerError(error));
    this.completion.resolve(completionOf(message));
    this.host.release();
  }

  /** Any terminal message answers a cancellation; frames already sent are dropped. */
  private acceptWhileCancelling(type: string, message: unknown): void {
    if (type === "route-stream-head" || type === "route-stream-frame") return;
    if (!TERMINAL_TYPES.has(type)) {
      this.host.fail("Worker answered a cancelled request with an invalid message");
      return;
    }
    const answered = this.phase === "body";
    const reason = this.cancelReason ?? new Error("Request cancelled");
    if (field(message, "running") === true) this.host.linger();
    this.settle();
    this.completion.resolve(completionOf(message));
    this.host.release();
    if (!answered) this.host.reject(reason);
  }

  private breach(kind: RouteStreamBreach): void {
    if (this.phase === "done") return;
    const answered = this.phase === "body";
    const cancelReason = this.cancelReason;
    this.settle();
    // Released first, so replacing the worker does not settle this request twice.
    this.host.release();
    const breachError = this.host.breach(kind);
    const error = cancelReason ?? breachError;
    if (answered) this.controller?.error(error);
    else this.host.reject(error);
    this.completion.resolve({});
  }
}
