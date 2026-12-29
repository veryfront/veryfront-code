import type { claimManagedBrokerAdmission } from "#veryfront/agent/service/managed-broker-admission.ts";
import { runtimeAdmissionEndpoint } from "#veryfront/agent/service/runtime-admission-transport.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { terminalRoute } from "#veryfront/agent/conversation/terminal-route.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import {
  isExplicitHostProjectCodeExecutionAllowed,
  reportsSourceContextFilesystem,
} from "#veryfront/security/project-locality.ts";

// A dedicated runtime executes its project's code in this process. Everything
// the admission claim and the deadline rely on is captured when the host loads
// this module, before any project code runs. Project modules that replace
// globals, prototype methods, accessors or inherited properties therefore
// cannot see the run's credentials, redirect them, forge an admission receipt,
// turn a refused claim into an accepted one, or move the deadline. Claim
// outcomes are recorded by host-side callbacks in closures, never inferred
// from an await resuming.
const hostApply = Reflect.apply;
const hostFetch = globalThis.fetch;
const HostPromise = Promise;
const hostPromiseThen = Promise.prototype.then;
const hostDateNow = Date.now;
const hostDateParse = Date.parse;
const hostIsFinite = Number.isFinite;
const hostIsSafeInteger = Number.isSafeInteger;
const hostMaxSafeInteger = Number.MAX_SAFE_INTEGER;
const hostOwnKeys = Reflect.ownKeys;
const hostPerformance = globalThis.performance;
const hostPerformanceNow = globalThis.performance.now;
const hostSetTimeout = globalThis.setTimeout;
const hostClearTimeout = globalThis.clearTimeout;
const hostObjectCreate = Object.create;
const hostGetPrototypeOf = Object.getPrototypeOf;
const hostGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const hostIsPrototypeOf = Object.prototype.isPrototypeOf;
const hostToLowerCase = String.prototype.toLowerCase;
const hostRegExpExec = RegExp.prototype.exec;
const hostFSWrapperPrototype = FSAdapterWrapper.prototype;
const hostFSWrapperIsMultiProject = hostFSWrapperPrototype.isMultiProjectMode;
const hostMultiProjectPrototype = MultiProjectFSAdapter.prototype;
const hostJsonParse = JSON.parse;
const hostJsonStringify = JSON.stringify;
const HostWeakSet = WeakSet;
const hostWeakSetAdd = WeakSet.prototype.add;
const hostWeakSetHas = WeakSet.prototype.has;
const HostAbortController = AbortController;
const hostAbort = AbortController.prototype.abort;
const hostEventListen = EventTarget.prototype.addEventListener;
const hostEventUnlisten = EventTarget.prototype.removeEventListener;
const HostArrayBuffer = ArrayBuffer;
const HostUint8Array = Uint8Array;
const hostTextDecode = TextDecoder.prototype.decode;
const hostDecoder = new TextDecoder("utf-8", { fatal: true });
const hostGetReader = ReadableStream.prototype.getReader;
const hostReaderRead = ReadableStreamDefaultReader.prototype.read;
const hostReaderCancel = ReadableStreamDefaultReader.prototype.cancel;
const hostTypedArraySet = (hostGetPrototypeOf(Uint8Array.prototype) as Uint8Array).set;

function hostGetter(owner: unknown, key: PropertyKey): (this: unknown) => unknown {
  const descriptor = hostGetOwnPropertyDescriptor(owner, key);
  const get = descriptor?.get;
  if (typeof get !== "function") throw new TypeError("Missing host accessor");
  return get;
}

const hostControllerSignal = hostGetter(AbortController.prototype, "signal");
const hostSignalAborted = hostGetter(AbortSignal.prototype, "aborted");
const hostResponseStatus = hostGetter(Response.prototype, "status");
const hostResponseBody = hostGetter(Response.prototype, "body");
const hostTypedArrayLength = hostGetter(hostGetPrototypeOf(Uint8Array.prototype), "byteLength");

const MAX_WAKE_MS = 1_000;
const MAX_RECEIPT_BYTES = 16 * 1024;
const MAX_LEASE_MS = 300_000;
const MAX_WORKER_ID_LENGTH = 256;
const CLAIM_TIMEOUT_MS = 5_000;

function wallNow(): number {
  return hostApply(hostDateNow, Date, []) as number;
}

function elapsedNow(): number {
  return hostApply(hostPerformanceNow, hostPerformance, []) as number;
}

/**
 * Wall-clock time that honours forward corrections but never moves backward,
 * so a clock rollback cannot extend a signed deadline.
 */
export function createForwardClock(
  wall: () => number = wallNow,
  elapsed: () => number = elapsedNow,
): () => number {
  let correction = wall() - elapsed();
  return () => {
    const monotonic = elapsed();
    const current = wall();
    const derived = monotonic + correction;
    const value = current > derived ? current : derived;
    correction = value - monotonic;
    return value;
  };
}

// One process-wide clock, based before any request or project code can run, so
// a rollback before a claim cannot revive an expired deadline either.
const hostNow = createForwardClock();

/** Observe a native promise through host-side callbacks only. */
function observe<T>(
  promise: Promise<T>,
  fulfilled: (value: T) => void,
  rejected: (reason: unknown) => void,
): void {
  hostApply(hostPromiseThen, promise, [fulfilled, rejected]);
}

function ignore(): void {}

/** Read an own data property only; inherited and accessor values are ignored. */
function ownValue(owner: unknown, key: PropertyKey): unknown {
  if (owner === null || (typeof owner !== "object" && typeof owner !== "function")) {
    return undefined;
  }
  const descriptor = hostApply(hostGetOwnPropertyDescriptor, Object, [owner, key]) as
    | PropertyDescriptor
    | undefined;
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Read an optional function only from an own data property. An inherited or
 * accessor value (for example one planted on Object.prototype) is ignored.
 */
export function ownFunction<T extends (...args: never[]) => unknown>(
  owner: unknown,
  key: PropertyKey,
): T | undefined {
  const value = ownValue(owner, key);
  return typeof value === "function" ? value as T : undefined;
}

function nullRecord(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  const record = hostApply(hostObjectCreate, Object, [null]) as Record<string, unknown>;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    record[entry[0]] = entry[1];
  }
  return record;
}

/** Whether a request's filesystem can enter another pinned source context. */
function canEnterSourceContext(ctx: unknown): boolean {
  const fs = ownValue(ownValue(ctx, "adapter"), "fs");
  if (hostApply(hostIsPrototypeOf, hostFSWrapperPrototype, [fs])) {
    return hostApply(hostFSWrapperIsMultiProject, fs, []) === true;
  }
  return hostApply(hostIsPrototypeOf, hostMultiProjectPrototype, [fs]) as boolean ||
    reportsSourceContextFilesystem(ctx);
}

/**
 * Account-agent publication protocol this runtime implements for a project.
 *
 * Version 2 adds single-use dispatch admission. It is served by a runtime an
 * operator pinned to one tenant project, for that project only, or by an
 * unpinned runtime whose operator opted in to shared account agents. The runtime
 * claims the admission before running a published agent, and the request's
 * multi-project filesystem can load the agent's pinned release, including
 * another project's. It must also hold the host's explicit project code grant,
 * read on its own so the filesystem's mode is only asked once. Every
 * other runtime and project keeps version 1, and runtimes that may not execute
 * project code report nothing (see the capabilities handler).
 *
 * The capabilities report and the stream handler's claim both use this
 * predicate, so a runtime never reports version 2 without claiming. The pin is
 * the context's own `dedicatedProjectId` and the opt-in its own
 * `sharedAccountAgents`, both fixed when the server starts. A pin always wins.
 */
export function servesAccountAgentProtocolV2(
  ctx: unknown,
  projectId: string | undefined,
): boolean {
  if (typeof projectId !== "string") return false;
  const pin = ownValue(ctx, "dedicatedProjectId");
  const served = pin === undefined
    ? ownValue(ctx, "sharedAccountAgents") === true
    : typeof pin === "string" && hostApply(hostToLowerCase, projectId, []) === pin;
  return served && isExplicitHostProjectCodeExecutionAllowed(ctx) && canEnterSourceContext(ctx);
}

export type ClaimRunAdmission = typeof claimManagedBrokerAdmission;
type ClaimInput = Parameters<ClaimRunAdmission>[0];

function admissionFailure(status: number): BrokerIngressError {
  if (status === 409) return new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  if (status === 401 || status === 403) {
    return new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  return new BrokerIngressError(503, "BROKER_UNAVAILABLE");
}

/** Cancel a response nobody will read, through native methods only. */
export function cancelBody(response: Response): void {
  const body = hostApply(hostResponseBody, response, []) as ReadableStream | null;
  if (body === null) return;
  const reader = hostApply(hostGetReader, body, []) as ReadableStreamDefaultReader;
  observe(hostApply(hostReaderCancel, reader, []) as Promise<void>, ignore, ignore);
}

/**
 * Read a response body through native methods. `done` receives the bytes, or
 * undefined once the body exceeds `limit`.
 */
function readBoundedBody(
  response: Response,
  limit: number,
  done: (bytes: Uint8Array | undefined) => void,
  failed: (reason: unknown) => void,
): void {
  const body = hostApply(hostResponseBody, response, []) as ReadableStream<Uint8Array> | null;
  if (body === null) {
    done(new HostUint8Array(0));
    return;
  }
  const reader = hostApply(hostGetReader, body, []) as ReadableStreamDefaultReader<Uint8Array>;
  const backing = new HostArrayBuffer(limit);
  const buffer = new HostUint8Array(backing);
  let length = 0;
  const step = () => {
    observe(
      hostApply(hostReaderRead, reader, []) as Promise<ReadableStreamReadResult<Uint8Array>>,
      (result) => {
        try {
          if (ownValue(result, "done") === true) {
            done(new HostUint8Array(backing, 0, length));
            return;
          }
          const chunk = ownValue(result, "value");
          const size = hostApply(hostTypedArrayLength, chunk, []) as number;
          if (size > limit - length) {
            observe(hostApply(hostReaderCancel, reader, []) as Promise<void>, ignore, ignore);
            done(undefined);
            return;
          }
          hostApply(hostTypedArraySet, buffer, [chunk, length]);
          length += size;
          step();
        } catch (error) {
          failed(error);
        }
      },
      failed,
    );
  };
  step();
}

// The UUID forms the shared receipt schema accepts.
const UUID_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-(?:0{4}-){3}0{12}|f{8}-(?:f{4}-){3}f{12})$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    hostApply(hostRegExpExec, UUID_PATTERN, [value]) !== null;
}

/** UUIDs name the same record in any letter case. */
export function sameProjectId(received: unknown, expected: unknown): boolean {
  return typeof received === "string" && typeof expected === "string" &&
    hostApply(hostToLowerCase, received, []) === hostApply(hostToLowerCase, expected, []);
}

/** Both values must be UUIDs, as in the shared receipt schema. */
function sameUuid(received: unknown, expected: string): boolean {
  return isUuid(received) && sameProjectId(received, expected);
}

function isBoundedInteger(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && hostIsSafeInteger(value) && value >= min && value <= max;
}

/** Whether a parsed JSON value is an object with exactly `keys` own fields. */
function hasExactFields(value: unknown, keys: readonly string[]): boolean {
  if (value === null || typeof value !== "object") return false;
  const owned = hostApply(hostOwnKeys, Reflect, [value]) as PropertyKey[];
  if (owned.length !== keys.length) return false;
  for (let index = 0; index < keys.length; index++) {
    if (hostApply(hostGetOwnPropertyDescriptor, Object, [value, keys[index]!]) === undefined) {
      return false;
    }
  }
  return true;
}

/** Accept only the complete, strict receipt for this exact run, cursor and generation. */
function assertReceipt(receipt: unknown, input: ClaimInput, generation: string): void {
  const identity = ownValue(receipt, "identity");
  const dispatch = ownValue(receipt, "generation");
  const worker = ownValue(dispatch, "worker_id");
  if (
    !hasExactFields(receipt, [
      "version",
      "accepted",
      "identity",
      "generation",
      "lease_remaining_ms",
      "acknowledged_event_id",
      "acknowledged_external_sequence",
    ]) ||
    !hasExactFields(identity, ["project_id", "canonical_run_id", "public_run_id"]) ||
    !hasExactFields(dispatch, ["worker_id", "dispatch_nonce", "transport_recovery_attempt"]) ||
    typeof worker !== "string" || worker.length < 1 || worker.length > MAX_WORKER_ID_LENGTH ||
    !isBoundedInteger(
      ownValue(dispatch, "transport_recovery_attempt"),
      0,
      hostMaxSafeInteger,
    ) ||
    !isBoundedInteger(ownValue(receipt, "lease_remaining_ms"), 1, MAX_LEASE_MS) ||
    ownValue(receipt, "version") !== 1 || ownValue(receipt, "accepted") !== true ||
    !sameUuid(ownValue(identity, "project_id"), input.projectId) ||
    !sameUuid(ownValue(identity, "canonical_run_id"), input.canonicalRunId) ||
    ownValue(identity, "public_run_id") !== input.runId ||
    !sameUuid(ownValue(dispatch, "dispatch_nonce"), generation) ||
    ownValue(receipt, "acknowledged_event_id") !== input.latestEventId ||
    ownValue(receipt, "acknowledged_external_sequence") !== input.latestExternalEventSequence
  ) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
}

/**
 * Claim the dispatch from the host-owned API using only captured built-ins.
 * The request goes to the one endpoint string, and the receipt is read through
 * native accessors and checked against the exact run, cursor and generation.
 * Exported for tests, which pass a recording transport.
 */
export function claimWithHostIntrinsics(
  input: ClaimInput,
  transport: typeof globalThis.fetch = hostFetch,
): Promise<void> {
  return new HostPromise<void>((resolve, reject) => {
    let timer: unknown;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) hostApply(hostClearTimeout, globalThis, [timer]);
      if (error === undefined) {
        resolve(undefined);
        return;
      }
      reject(
        error instanceof BrokerIngressError
          ? error
          : new BrokerIngressError(503, "BROKER_UNAVAILABLE"),
      );
    };
    try {
      const terminal = terminalRoute(input.terminalAuthToken, input.runId);
      if (terminal.id !== input.canonicalRunId) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
      const endpoint = requireHostPrivateApiHttps(
        runtimeAdmissionEndpoint(input.apiUrl, input.canonicalRunId, "admission"),
      );
      const budget = input.timeoutMs === undefined || input.timeoutMs > CLAIM_TIMEOUT_MS
        ? CLAIM_TIMEOUT_MS
        : input.timeoutMs;
      if (!hostIsFinite(budget) || budget <= 0) {
        throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
      }
      const controller = new HostAbortController();
      const abort = () => {
        hostApply(hostAbort, controller, []);
        finish(new BrokerIngressError(503, "BROKER_UNAVAILABLE"));
      };
      if (hostApply(hostSignalAborted, input.signal, [])) {
        abort();
        return;
      }
      hostApply(hostEventListen, input.signal, ["abort", abort, nullRecord([["once", true]])]);
      timer = hostApply(hostSetTimeout, globalThis, [abort, budget]);
      const init = nullRecord([
        ["method", "POST"],
        ["redirect", "error"],
        ["signal", hostApply(hostControllerSignal, controller, [])],
        [
          "headers",
          nullRecord([
            ["authorization", `Bearer ${input.authToken}`],
            ["content-type", "application/json"],
            ["x-veryfront-run-terminal-token", input.terminalAuthToken],
          ]),
        ],
        [
          "body",
          hostApply(hostJsonStringify, JSON, [nullRecord([
            ["latest_event_id", input.latestEventId],
            ["latest_external_event_sequence", input.latestExternalEventSequence],
          ])]),
        ],
      ]);
      observe(
        hostApply(transport, globalThis, [endpoint, init]) as Promise<Response>,
        (response) => {
          try {
            const status = hostApply(hostResponseStatus, response, []) as number;
            if (status !== 200) {
              cancelBody(response);
              finish(admissionFailure(status));
              return;
            }
            readBoundedBody(response, MAX_RECEIPT_BYTES, (bytes) => {
              try {
                if (bytes === undefined) throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
                assertReceipt(
                  hostApply(hostJsonParse, JSON, [hostApply(hostTextDecode, hostDecoder, [bytes])]),
                  input,
                  terminal.generation,
                );
                finish();
              } catch (error) {
                finish(error);
              }
            }, finish);
          } catch (error) {
            finish(error);
          }
        },
        finish,
      );
    } catch (error) {
      finish(error);
    }
  });
}

/** The signed deadline of an admitted run, guarded from admission until it settles. */
export interface DeadlineGuard {
  /** Whether the deadline has passed. */
  readonly passed: boolean;
  /** Aborted once the deadline passes or the request ends. */
  readonly signal: AbortSignal;
  /** Throw once the deadline has passed or the request has ended. */
  assertActive(): void;
  /**
   * Settle with the guard's refusal once the deadline passes or the request
   * ends before `work` does: 409 BROKER_RUN_NOT_ACTIVE or 503 BROKER_UNAVAILABLE.
   * `settled` runs once `work` itself settles. `dropped` tells it the refusal
   * won, so it must dispose of `value`, which no caller will receive.
   */
  race<T>(
    work: Promise<T>,
    settled?: (value: T | undefined, dropped: boolean) => void,
  ): Promise<T>;
  /** Cancel again, for a run registered after the guard fired. */
  repeatCancellation(): void;
  /** Transfer cancellation to the signed deadline when detached execution accepts the run. */
  detachRequest(): void;
  /** Disarm the guard. */
  stop(): void;
}

/** The admitted dispatch's signed deadline, enforced until the run settles. */
export interface AdmittedDispatch {
  /** Refuse the run once its signed deadline has passed. */
  assertBeforeDeadline(): void;
  /**
   * Call `cancel` once the deadline passes or `request` aborts. The guard
   * wakes at least every second and compares a forward-only clock with the
   * absolute deadline, so clock corrections and long waits neither delay nor
   * advance cancellation.
   */
  armDeadline(cancel: () => void, request?: AbortSignal): DeadlineGuard;
}

const admittedDispatches = new HostWeakSet<object>();

/**
 * Accept only a dispatch this module admitted, so replaced promise machinery
 * cannot hand the handler a substitute or turn a refusal into a result.
 */
export function requireAdmittedDispatch(value: unknown): AdmittedDispatch {
  if (
    value === null || typeof value !== "object" ||
    !hostApply(hostWeakSetHas, admittedDispatches, [value])
  ) {
    throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
  }
  return value as AdmittedDispatch;
}

function armDeadlineGuard(
  deadline: number | undefined,
  now: () => number,
  cancel: () => void,
  request: AbortSignal | undefined,
): DeadlineGuard {
  let passed = false;
  let stopped = false;
  let refusal: BrokerIngressError | undefined;
  let timer: unknown;
  let rejectExpiry: (reason: unknown) => void = ignore;
  const controller = new HostAbortController();
  const expiry = new HostPromise<never>((_resolve, reject) => {
    rejectExpiry = reject;
  });
  // Observed only through race(); never left unhandled.
  observe(expiry, ignore, ignore);
  const end = (reason: BrokerIngressError) => {
    if (stopped) return;
    stopped = true;
    refusal = reason;
    if (timer !== undefined) hostApply(hostClearTimeout, globalThis, [timer]);
    timer = undefined;
    try {
      hostApply(hostAbort, controller, []);
      cancel();
    } finally {
      rejectExpiry(reason);
    }
  };
  const expire = () => {
    passed = true;
    end(new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE"));
  };
  const requestEnded = () => end(new BrokerIngressError(503, "BROKER_UNAVAILABLE"));
  const wake = () => {
    timer = undefined;
    if (stopped || deadline === undefined) return;
    const remaining = hostIsFinite(deadline) ? deadline - now() : 0;
    if (remaining <= 0) {
      expire();
      return;
    }
    timer = hostApply(hostSetTimeout, globalThis, [
      wake,
      remaining < MAX_WAKE_MS ? remaining : MAX_WAKE_MS,
    ]);
  };
  wake();
  if (request !== undefined) {
    if (hostApply(hostSignalAborted, request, [])) {
      requestEnded();
    } else {
      hostApply(hostEventListen, request, ["abort", requestEnded, nullRecord([["once", true]])]);
    }
  }
  return {
    get passed() {
      return passed;
    },
    signal: hostApply(hostControllerSignal, controller, []) as AbortSignal,
    assertActive() {
      if (refusal !== undefined) throw refusal;
    },
    race<T>(
      work: Promise<T>,
      settled: (value: T | undefined, dropped: boolean) => void = ignore,
    ): Promise<T> {
      return new HostPromise<T>((resolve, reject) => {
        observe(work, (value) => {
          const dropped = refusal !== undefined;
          if (dropped) reject(refusal);
          else resolve(value);
          settled(value, dropped);
        }, (reason) => {
          reject(reason);
          settled(undefined, refusal !== undefined);
        });
        observe(expiry, ignore, reject);
      });
    },
    repeatCancellation() {
      if (refusal !== undefined) cancel();
    },
    detachRequest() {
      if (request) hostApply(hostEventUnlisten, request, ["abort", requestEnded]);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) hostApply(hostClearTimeout, globalThis, [timer]);
      timer = undefined;
    },
  };
}

/**
 * Consume the dispatch's single-use admission before discovery, tools or
 * inference run. Every missing input or failed claim refuses the run.
 */
export async function claimAccountAgentDispatchAdmission(input: {
  apiUrl: string;
  authToken: string;
  terminalToken: string | null;
  projectId: string | undefined;
  runId: string;
  sourceIsBranch: boolean;
  crossProjectWithoutInference: boolean;
  /** Another project's agent with no credential to read its pinned source. */
  crossProjectWithoutSource: boolean;
  persistence:
    | { canonicalRunId: string; latestEventId: number; latestExternalEventSequence: number }
    | undefined;
  /** The run's signed deadline. An expired dispatch never consumes its admission. */
  deadlineAt: string | undefined;
  signal: AbortSignal;
  /** Test seam, honoured only as an own property. */
  claim?: ClaimRunAdmission;
  /** Test seam, honoured only as an own property. */
  now?: () => number;
}): Promise<AdmittedDispatch> {
  const now = ownFunction<() => number>(input, "now") ?? hostNow;
  const claim = ownFunction<ClaimRunAdmission>(input, "claim") ?? claimWithHostIntrinsics;
  const deadlineAt = ownValue(input, "deadlineAt");
  const deadline = typeof deadlineAt === "string"
    ? hostApply(hostDateParse, Date, [deadlineAt]) as number
    : undefined;
  const remainingMs = () => {
    if (deadline === undefined) return undefined;
    const remaining = hostIsFinite(deadline) ? deadline - now() : 0;
    if (remaining <= 0) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
    return remaining;
  };
  const assertBeforeDeadline = () => {
    remainingMs();
  };
  const persistence = input.persistence;
  const terminalToken = input.terminalToken;
  const projectId = input.projectId;
  if (!persistence || !terminalToken || !input.authToken || !projectId || input.sourceIsBranch) {
    throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
  }
  // A published agent from another project cannot borrow this runtime's model
  // access, and cannot run without a credential for its own pinned source.
  if (input.crossProjectWithoutInference || input.crossProjectWithoutSource) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const timeoutMs = remainingMs();
  // Host-side callbacks record the outcome; the await resuming proves nothing.
  let accepted = false;
  let refusal: unknown = new BrokerIngressError(503, "BROKER_UNAVAILABLE");
  await new HostPromise<void>((settle) => {
    const refuse = (error: unknown) => {
      refusal = error;
      settle(undefined);
    };
    let pending: Promise<void>;
    try {
      pending = claim({
        apiUrl: input.apiUrl,
        authToken: input.authToken,
        terminalAuthToken: terminalToken,
        projectId,
        runId: input.runId,
        canonicalRunId: persistence.canonicalRunId,
        latestEventId: persistence.latestEventId,
        latestExternalEventSequence: persistence.latestExternalEventSequence,
        timeoutMs,
        signal: input.signal,
      });
      observe(pending, () => {
        accepted = true;
        settle(undefined);
      }, refuse);
    } catch (error) {
      refuse(error);
    }
  });
  if (!accepted) {
    // A claim cut off by the deadline reports the run as no longer active.
    assertBeforeDeadline();
    throw refusal;
  }
  // A claim that outlived the deadline must not start execution.
  assertBeforeDeadline();
  const dispatch: AdmittedDispatch = {
    assertBeforeDeadline,
    armDeadline: (cancel, request) => armDeadlineGuard(deadline, now, cancel, request),
  };
  hostApply(hostWeakSetAdd, admittedDispatches, [dispatch]);
  return dispatch;
}
