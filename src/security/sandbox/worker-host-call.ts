/**
 * Worker side of host service calls.
 *
 * A project worker has no filesystem write, environment or subprocess
 * permission. Framework code that needs one of those for a request asks the
 * host instead: it posts a `host-call` for the running request and awaits the
 * matching `host-call-result`. The host decides per request which services
 * exist and runs them with its own record of the request's project, so a call
 * can only reach what that request's project already owns.
 *
 * Intrinsics are captured at module load, before any project code runs.
 *
 * @module security/sandbox/worker-host-call
 */

import { createPrivateAsyncLocalStorage } from "../private-async-context.ts";
import { MAX_WORKER_HOST_CALLS_PER_REQUEST, type WorkerHostCall } from "./worker-types.ts";

const apply = Reflect.apply;
const NativeError = Error;
const NativeMap = Map;
const NativePromise = Promise;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapForEach = Map.prototype.forEach;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const promiseThen = Promise.prototype.then;
const addEventListener = EventTarget.prototype.addEventListener;
const randomUUID = crypto.randomUUID.bind(crypto);

interface PendingHostCall {
  requestId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WaitingHostCall {
  /** The call starts once fewer than this many are in flight. */
  maxActive: number;
  start: () => void;
  reject: (error: Error) => void;
}

interface HostCallScope {
  requestId: string;
  readonly mcpDiscovery: boolean;
  active: number;
  /** Calls waiting for a free slot, by arrival. Absent when the request refuses them instead. */
  readonly waiting?: Map<number, WaitingHostCall>;
  arrivals: number;
  /** Work the request stays open for after its response is complete. */
  readonly holds: Promise<void>[];
}

type SendHostCall = (message: WorkerHostCall) => void;

const requestScope = createPrivateAsyncLocalStorage<HostCallScope>();
const pendingCalls = new NativeMap<string, PendingHostCall>();
const queuedScopes = new NativeMap<string, HostCallScope>();
const MAX_WAITING_HOST_CALLS = 1_024;
let sendHostCall: SendHostCall | null = null;

/** Install the control-channel sender. The worker script calls this once. */
export function installWorkerHostCallSender(send: SendHostCall): void {
  sendHostCall = send;
}

/** Run one request so framework code inside it can call host services. */
export function runWithWorkerHostCalls<T>(requestId: string, fn: () => T, mcpDiscovery = false): T {
  return requestScope.run({ requestId, mcpDiscovery, active: 0, holds: [], arrivals: 0 }, fn);
}

/** Whether the current route has its project's MCP inventory service. */
export function hasWorkerMCPDiscovery(): boolean {
  return requestScope.getStore()?.mcpDiscovery === true;
}

/** As {@link runWithWorkerHostCalls}, with calls above the in-flight limit waiting their turn. */
export function runWithQueuedWorkerHostCalls<T>(
  requestId: string,
  fn: () => T,
  mcpDiscovery = false,
): T {
  const scope: HostCallScope = {
    requestId,
    mcpDiscovery,
    active: 0,
    holds: [],
    waiting: new NativeMap(),
    arrivals: 0,
  };
  apply(mapSet, queuedScopes, [requestId, scope]);
  return requestScope.run(scope, fn);
}

/**
 * Keep the running request open until `work` settles. A request ends with its
 * response, and its host calls end with it; work that calls the host after
 * the response is complete holds the request open for that long.
 */
export function holdWorkerRequest(work: Promise<unknown>): void {
  const scope = requestScope.getStore();
  if (!scope) return;
  const settle = (): void => {};
  scope.holds[scope.holds.length] = apply(promiseThen, work, [settle, settle]) as Promise<void>;
}

/** Wait for the work the running request holds, including work held meanwhile. */
export async function settleWorkerRequestHolds(): Promise<void> {
  const holds = requestScope.getStore()?.holds;
  if (!holds) return;
  for (let index = 0; index < holds.length; index++) await holds[index];
}

/**
 * Ask the host to run `service` for the request this code is running in.
 * `maxActive` lowers the in-flight limit for this call, so a caller can keep
 * part of the request's budget free for the calls that end its work. A call
 * that still waits for its turn when `signal` aborts is never sent.
 */
export function callWorkerHost(
  service: string,
  payload: unknown,
  maxActive: number = MAX_WORKER_HOST_CALLS_PER_REQUEST,
  signal?: AbortSignal,
): Promise<unknown> {
  return new NativePromise<unknown>((resolve, reject) => {
    const scope = requestScope.getStore();
    const send = sendHostCall;
    if (!scope || !send) {
      reject(new NativeError("Host services are only available while a request runs"));
      return;
    }
    const { waiting } = scope;
    if (waiting && apply(mapGet, queuedScopes, [scope.requestId]) !== scope) {
      reject(new NativeError("Request finished before the host service call"));
      return;
    }

    const start = (): void => {
      const callId = randomUUID();
      scope.active++;
      const settle = (): boolean => {
        if (!apply(mapDelete, pendingCalls, [callId])) return false;
        scope.active--;
        if (waiting) startWaitingCall(waiting, scope.active);
        return true;
      };
      apply(mapSet, pendingCalls, [callId, {
        requestId: scope.requestId,
        resolve: (value: unknown) => {
          if (settle()) resolve(value);
        },
        reject: (error: Error) => {
          if (settle()) reject(error);
        },
      }]);

      try {
        send({ type: "host-call", id: scope.requestId, callId, service, payload });
      } catch {
        // The payload could not be cloned or the control channel is gone.
        if (settle()) reject(new NativeError("Host service call could not be sent"));
      }
    };

    const limit = Math.min(maxActive, MAX_WORKER_HOST_CALLS_PER_REQUEST);
    if (scope.active < limit) {
      start();
    } else if (waiting && apply(mapSize, waiting, []) < MAX_WAITING_HOST_CALLS) {
      const arrival = scope.arrivals++;
      apply(mapSet, waiting, [arrival, { maxActive: limit, start, reject }]);
      if (signal) {
        const withdraw = (): void => {
          if (apply(mapDelete, waiting, [arrival])) {
            reject(new NativeError("Host service call was cancelled before it started"));
          }
        };
        apply(addEventListener, signal, ["abort", withdraw, { once: true }]);
      }
    } else {
      reject(new NativeError("Too many concurrent host service calls for one request"));
    }
  });
}

/** The first waiting call that may start with `active` calls in flight, removed from the queue. */
function takeWaitingCall(
  waiting: Map<number, WaitingHostCall>,
  active: number,
): WaitingHostCall | undefined {
  let first = -1;
  let call: WaitingHostCall | undefined;
  // Insertion order is arrival order.
  apply(mapForEach, waiting, [(value: WaitingHostCall, arrival: number) => {
    if (call || active >= value.maxActive) return;
    first = arrival;
    call = value;
  }]);
  if (call) apply(mapDelete, waiting, [first]);
  return call;
}

function startWaitingCall(waiting: Map<number, WaitingHostCall>, active: number): void {
  takeWaitingCall(waiting, active)?.start();
}

/** Settle the call a `host-call-result` answers. Unknown results are ignored. */
export function settleWorkerHostCall(callId: string, ok: boolean, value: unknown): void {
  const pending = apply(mapGet, pendingCalls, [callId]) as PendingHostCall | undefined;
  if (!pending) return;
  if (ok) pending.resolve(value);
  else pending.reject(new NativeError("Host service call failed"));
}

/** Reject the calls a finished request left unanswered. */
export function abandonWorkerHostCalls(requestId: string): void {
  const scope = apply(mapGet, queuedScopes, [requestId]) as HostCallScope | undefined;
  apply(mapDelete, queuedScopes, [requestId]);
  if (scope?.waiting) {
    const { waiting } = scope;
    for (let call = takeWaitingCall(waiting, -1); call; call = takeWaitingCall(waiting, -1)) {
      call.reject(new NativeError("Request finished before the host service call"));
    }
  }
  const abandoned: PendingHostCall[] = [];
  apply(mapForEach, pendingCalls, [(pending: PendingHostCall) => {
    if (pending.requestId === requestId) abandoned[abandoned.length] = pending;
  }]);
  for (let index = 0; index < abandoned.length; index++) {
    abandoned[index]!.reject(new NativeError("Request finished before the host service call"));
  }
}
