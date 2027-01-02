/**
 * Project Worker
 *
 * Wraps a single Deno Worker for one project. Manages the Worker lifecycle,
 * sends/receives structured messages, enforces per-request timeouts,
 * and serializes errors across the Worker boundary.
 *
 * @module security/sandbox/project-worker
 */

import {
  captureRequestContext,
  getRequestContext,
  getRequestLogger,
} from "#veryfront/utils/logger/request-context.ts";
import { validateDataResult } from "#veryfront/data/data-result-validation.ts";
import { notFound, redirect } from "#veryfront/data/helpers.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { getConsoleCaptureFields } from "#veryfront/routing/api/route-console.ts";
import {
  getProjectNoticeLevel,
  parseProjectNotice,
  type ProjectNotice,
  writeProjectNotice,
} from "#veryfront/utils/logger/project-notice.ts";
import {
  getLoggedLevel,
  getWorkerConsoleLevelMask,
  isWorkerConsoleLevelEnabled,
  projectConsoleBudget,
  WORKER_CONSOLE_LIMIT_MESSAGE,
  WORKER_CONSOLE_MESSAGE_LIMIT,
  WORKER_CONSOLE_UNLOGGED_LIMIT,
  type WorkerConsoleLevel,
} from "./worker-console.ts";
import { serverLogger } from "#veryfront/utils";
import { getActiveTraceparent, withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { validateIsolatedSsrRendererModuleUrl } from "#veryfront/extensions/rendering/index.ts";
import {
  INVALID_ARGUMENT,
  PROJECT_WORKER_RESTARTED,
  SSR_OUTPUT_LIMIT_EXCEEDED,
  TIMEOUT_ERROR,
  UNKNOWN_ERROR,
} from "#veryfront/errors";
import { MAX_TIMER_DELAY_MS } from "#veryfront/utils/timer.ts";
import { startWorkerEgressBroker, type WorkerEgressBroker } from "./worker-egress-guard.ts";
import type { ResolveWorkerHost } from "./worker-egress-types.ts";
import { type ProvisionalRender, ProvisionalRenderGate } from "./provisional-render.ts";
import type { WorkerPermissions } from "./worker-permissions.ts";
import { type ProjectRunnerPermissions, ProjectRunnerProcess } from "./project-runner-process.ts";
import { createWorkerReadScopeGenerationAudit } from "./worker-read-scope.ts";
import { deserializeWorkerError } from "./worker-error-boundary.ts";
import { isRouteStreamMessageType, RouteRequestStream } from "./route-request-stream.ts";
import type {
  IsolatedHeadRegistration,
  NameToolCall,
  PreparedReactRenderer,
  RouteStreamBreach,
  RouteStreamLimits,
  SerializedError,
  WorkerHostCallResult,
  WorkerHostServices,
  WorkerRequest,
  WorkerResponse,
  WorkerSSRExecutionOpen,
  WorkerSSROutputLimit,
  WorkerSSRWireError,
  WorkerSSRWireResult,
  WorkerStreamCredit,
  WorkerStreamEnd,
  WorkerStreamFrame,
} from "./worker-types.ts";
import {
  DEFAULT_ROUTE_STREAM_LIMITS,
  MAX_ISOLATED_HEAD_PAYLOAD_CHARS,
  MAX_ISOLATED_HEAD_REGISTRATIONS,
  MAX_WORKER_HOST_CALL_NAME_CHARS,
  MAX_WORKER_HOST_CALLS_PER_REQUEST,
  MAX_WORKER_REQUEST_ID_CHARS,
  MAX_WORKER_SSR_CHUNK_BYTES,
  MAX_WORKER_SSR_OUTPUT_BYTES,
  MAX_WORKER_SSR_OUTPUT_CHUNKS,
} from "./worker-types.ts";

const MAX_RECENT_CONSOLES = 1_000;
const logger = serverLogger.component("project-worker");
const textEncoder = new TextEncoder();
const NativeMessageChannel = MessageChannel;
const apply = Reflect.apply;
const eventTargetAddEventListener = EventTarget.prototype.addEventListener;
const eventPreventDefault = Event.prototype.preventDefault;
const messagePortClose = MessagePort.prototype.close;
const messagePortPostMessage = MessagePort.prototype.postMessage;
const messagePortStart = MessagePort.prototype.start;
const arrayIncludes = Array.prototype.includes;
const arrayPush = Array.prototype.push;
const arraySort = Array.prototype.sort;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const getPrototypeOf = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const freezeObject = Object.freeze;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringTrim = String.prototype.trim;
const textEncoderEncode = TextEncoder.prototype.encode;
const arrayBufferPrototype = ArrayBuffer.prototype;
const uint8ArrayPrototype = Uint8Array.prototype;
const typedArrayPrototype = getPrototypeOf(uint8ArrayPrototype);
const typedArrayBufferGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get
  : undefined;
const typedArrayByteLengthGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get
  : undefined;
const typedArrayByteOffsetGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get
  : undefined;
const arrayBufferByteLengthGetter = getOwnPropertyDescriptor(
  arrayBufferPrototype,
  "byteLength",
)?.get;
const arrayBufferResizableGetter = getOwnPropertyDescriptor(
  arrayBufferPrototype,
  "resizable",
)?.get;
const setBytes = Uint8Array.prototype.set;
let workerPostMessage: ((...args: never[]) => unknown) | undefined;

function postWorkerMessage(
  worker: Worker | ProjectRunnerProcess,
  message: unknown,
  transfer?: readonly Transferable[],
): void {
  if (worker instanceof ProjectRunnerProcess) {
    worker.postMessage(message, transfer);
    return;
  }
  const postMessage = workerPostMessage ??= worker.postMessage as (...args: never[]) => unknown;
  apply(
    postMessage,
    worker,
    transfer === undefined ? [message] : [message, transfer],
  );
}

function requireWorkerRequestId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_WORKER_REQUEST_ID_CHARS
  ) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Worker request id must be a non-empty string no longer than ${MAX_WORKER_REQUEST_ID_CHARS} characters`,
    });
  }
  return value;
}

function requireRequestTimeoutMs(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_TIMER_DELAY_MS
  ) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Project worker requestTimeoutMs must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`,
    });
  }
  return value;
}

const WORKER_PERMISSION_KEYS = Object.freeze(
  [
    "read",
    "write",
    "net",
    "env",
    "run",
    "ffi",
    "sys",
    "import",
  ] as const satisfies readonly (keyof WorkerPermissions)[],
);
const MAX_WORKER_PERMISSION_ENTRIES = 4_096;
const MAX_WORKER_PERMISSION_VALUE_CHARS = 16_384;
const MAX_WORKER_PERMISSION_UTF8_BYTES = 1024 * 1024;

function invalidWorkerPermissions(detail: string): never {
  throw new TypeError(`Project worker permissions ${detail}`);
}

function containsAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const codePoint = apply(stringCharCodeAt, value, [index]);
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function snapshotPermissionScope(
  value: unknown,
  field: "read" | "env" | "import" | "net",
): boolean | readonly string[] {
  if (typeof value === "boolean") return value;

  let descriptors: Record<PropertyKey, PropertyDescriptor>;
  let prototype: object | null;
  let isArray: boolean;
  try {
    isArray = arrayIsArray(value);
    prototype = typeof value === "object" && value !== null ? getPrototypeOf(value) : null;
    descriptors = typeof value === "object" && value !== null
      ? getOwnPropertyDescriptors(value)
      : {};
  } catch {
    return invalidWorkerPermissions(`${field} scope could not be inspected`);
  }
  if (!isArray || prototype !== Array.prototype) {
    return invalidWorkerPermissions(`${field} must be a boolean or plain string array`);
  }

  const lengthDescriptor = descriptors.length;
  const length = lengthDescriptor && "value" in lengthDescriptor
    ? lengthDescriptor.value
    : undefined;
  if (
    !Number.isSafeInteger(length) || length < 0 ||
    length > MAX_WORKER_PERMISSION_ENTRIES ||
    ownKeys(descriptors).length !== length + 1
  ) {
    return invalidWorkerPermissions(`${field} must be a bounded dense string array`);
  }

  const values: string[] = [];
  let utf8Bytes = 0;
  for (let index = 0; index < length; index++) {
    const descriptor = descriptors[String(index)];
    const entry = descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined;
    if (
      typeof entry !== "string" || entry.length === 0 ||
      entry.length > MAX_WORKER_PERMISSION_VALUE_CHARS ||
      apply(stringTrim, entry, []) !== entry || containsAsciiControl(entry)
    ) {
      return invalidWorkerPermissions(`${field} contains a noncanonical entry`);
    }
    utf8Bytes += apply(textEncoderEncode, textEncoder, [entry]).byteLength;
    if (utf8Bytes > MAX_WORKER_PERMISSION_UTF8_BYTES) {
      return invalidWorkerPermissions(`${field} exceeds its byte budget`);
    }
    if (!apply(arrayIncludes, values, [entry])) {
      apply(arrayPush, values, [entry]);
    }
  }

  apply(arraySort, values, []);
  return freezeObject(values);
}

function snapshotWorkerPermissions(value: unknown): Readonly<WorkerPermissions> {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    return invalidWorkerPermissions("must be a plain object");
  }

  let descriptors: Record<PropertyKey, PropertyDescriptor>;
  let prototype: object | null;
  try {
    prototype = getPrototypeOf(value);
    descriptors = getOwnPropertyDescriptors(value);
  } catch {
    return invalidWorkerPermissions("could not be inspected");
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return invalidWorkerPermissions("must be a plain object");
  }

  const keys = ownKeys(descriptors);
  if (
    keys.length !== WORKER_PERMISSION_KEYS.length ||
    !WORKER_PERMISSION_KEYS.every((key) => keys.includes(key))
  ) {
    return invalidWorkerPermissions("must contain exactly the supported fields");
  }

  const readValue = (key: keyof WorkerPermissions): unknown => {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return invalidWorkerPermissions(`${key} must be an enumerable data property`);
    }
    return descriptor.value;
  };
  const requireBoolean = (key: "write" | "net" | "run" | "ffi" | "sys"): boolean => {
    const candidate = readValue(key);
    if (typeof candidate !== "boolean") {
      return invalidWorkerPermissions(`${key} must be a boolean`);
    }
    return candidate;
  };

  return freezeObject({
    read: snapshotPermissionScope(readValue("read"), "read"),
    write: requireBoolean("write"),
    net: requireBoolean("net"),
    env: snapshotPermissionScope(readValue("env"), "env"),
    run: requireBoolean("run"),
    ffi: requireBoolean("ffi"),
    sys: requireBoolean("sys"),
    import: snapshotPermissionScope(readValue("import"), "import"),
  });
}

// Intersection with the DOM `WorkerOptions` so the value is assignable to the
// `Worker` constructor without suppression — Deno reads the extra `deno` field
// at runtime even though the DOM lib type doesn't declare it.
type ScopedWorkerPermissions = Omit<WorkerPermissions, "net" | "write"> & {
  net: readonly string[] | boolean;
  write: readonly string[] | boolean;
};
type ExtendedWorkerOptions = WorkerOptions & {
  deno?: { permissions: Readonly<ScopedWorkerPermissions> };
};

export interface ProjectWorkerOptions {
  projectId: string;
  permissions: WorkerPermissions;
  requestTimeoutMs: number;
  /** Limits of a streamed route response; unset limits keep their defaults. */
  routeStreamLimits?: Partial<RouteStreamLimits>;
  workerScriptUrl?: string;
  /** Extension-owned renderer module imported only for isolated SSR requests. */
  isolatedSsrRendererModuleUrl?: string;
  /** The React to render with instead of that renderer's. */
  reactRenderer?: PreparedReactRenderer;
  /** Start without the code for agents, models and skills, which no page can use. */
  rendersPagesOnly?: boolean;
  /**
   * Lets a worker process take provisional renders. Called once when it must take
   * no other render; `lingers` while accepted ones may still send requests.
   */
  onProvisionalClose?: (lingers: boolean) => void;
  /** Override for deterministic egress resolution tests. */
  egressResolveHost?: ResolveWorkerHost;
  /** Host-owned policy snapshot. Project code must never be able to change it. */
  allowInternalEgress: boolean;
  /**
   * Where the worker script runs: a Worker in this process (default) or a
   * runner process of its own. Custom worker scripts support only "worker".
   */
  runner?: "worker" | "process";
  /**
   * Runner processes started ahead of time. A worker that runs in a process
   * takes one when there is one, and starts its own when there is not.
   */
  runnerSpares?: {
    take(permissions?: Readonly<ProjectRunnerPermissions>): ProjectRunnerProcess | null;
  };
}

interface PendingRequest {
  consoleLogger?: Logger;
  consoleProject?: string;
  consoleProjectSlug?: string;
  resolve: (value: WorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  expectedTypes: readonly string[];
  ssr?: SSRWireState;
  /** Services this request's project code may call; absent means none. */
  hostServices?: WorkerHostServices;
  nameToolCall?: NameToolCall;
  /** Host service calls of this request that have not settled. */
  activeHostCalls: number;
  /** Ends the host service work this request started; set by its first call. */
  hostCallAbort?: AbortController;
  /** Streaming and cancellation state of an API route or work request. */
  route?: RouteRequestStream;
  /** A work request learns that its worker stopped, apart from its own failures. */
  isWork?: boolean;
}

function endPendingRequest(pending: PendingRequest | undefined): void {
  pending?.hostCallAbort?.abort();
  pending?.route?.dispose();
}

/**
 * Requests awaiting a worker response. A request leaves the map on every way
 * it can end, so removing it here is what ends its host service work.
 */
class PendingRequests extends Map<string, PendingRequest> {
  override delete(id: string): boolean {
    endPendingRequest(this.get(id));
    return super.delete(id);
  }

  override clear(): void {
    for (const pending of this.values()) endPendingRequest(pending);
    super.clear();
  }
}

/** Per-request options for {@link ProjectWorker.execute}. */
export interface ProjectWorkerExecuteOptions {
  /** The render that this `render-ssr` request is part of, if it is provisional. */
  provisional?: ProvisionalRender;
  hostServices?: WorkerHostServices;
  /** Names the tool call this request runs. Only used in a worker that runs nothing else. */
  nameToolCall?: NameToolCall;
  /**
   * Cancels an API route or work request: the worker is told to stop that request and
   * is replaced only if it does not answer in time. Other request kinds
   * ignore it.
   */
  signal?: AbortSignal;
  /**
   * Called before the worker is replaced because a streamed response passed a
   * limit or a cancelled request did not stop. May return the error the
   * request ends with.
   */
  onStreamBreach?: (kind: RouteStreamBreach) => Error | undefined;
  /**
   * Called when a cancelled work request ends while its project code still
   * runs. `settled` resolves once that code has ended or the worker stopped.
   */
  onWorkLingers?: (settled: Promise<void>) => void;
}

/** Requests the worker can stop on their own, and whose console output is forwarded. */
function isCancellableRequest(request: WorkerRequest): boolean {
  return request.type === "execute-app-route" || request.type === "execute-pages-route" ||
    request.type === "run-work";
}

/** Whether the project's console output belongs in the request's own log. */
function hasRequestConsole(request: WorkerRequest): boolean {
  return isCancellableRequest(request) || request.type === "fetch-data" ||
    request.type === "inspect-api-route-methods" || request.type === "render-ssr";
}

function createStreamBreachError(kind: RouteStreamBreach): Error {
  return TIMEOUT_ERROR.create({
    detail: kind === "cancel"
      ? "Worker did not stop a cancelled request in time"
      : `Worker response stream passed its ${kind} limit`,
  });
}

interface StreamHandler {
  state: SSRWireState;
  onFrame: (chunk: Uint8Array) => void;
  onEnd: () => void;
  onError: (error: Error) => void;
}

interface SSRWireState {
  readonly generation: string;
  readonly token: string;
  readonly delivery: "string" | "stream";
  expectedSequence: number;
  creditAvailable: boolean;
  frameBuffered: boolean;
  terminal: boolean;
  outputBytes: number;
  outputFrames: number;
}

type SSRWireMessage =
  | WorkerStreamFrame
  | WorkerStreamEnd
  | WorkerSSROutputLimit
  | WorkerSSRWireResult
  | WorkerSSRWireError;

function createSSROutputByteLimitError(): Error {
  return SSR_OUTPUT_LIMIT_EXCEEDED.create({
    detail: `Isolated SSR output exceeded ${MAX_WORKER_SSR_OUTPUT_BYTES} bytes`,
  });
}

function createSSROutputChunkLimitError(): Error {
  return SSR_OUTPUT_LIMIT_EXCEEDED.create({
    detail: `Isolated SSR output exceeded ${MAX_WORKER_SSR_OUTPUT_CHUNKS} chunks`,
  });
}

function isOversizedSSRHtml(value: string): boolean {
  return value.length > MAX_WORKER_SSR_OUTPUT_BYTES ||
    textEncoder.encode(value).byteLength > MAX_WORKER_SSR_OUTPUT_BYTES;
}

function readOwnDataProperty(value: object, key: string): unknown {
  const descriptor = getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** Undefined for the project's own output, and null for an invalid notice. */
function readProjectNotice(
  notice: unknown,
  level: WorkerConsoleLevel,
): ProjectNotice | null | undefined {
  if (notice === undefined) return undefined;
  if (typeof notice !== "object" || notice === null) return null;
  const known = parseProjectNotice(
    readOwnDataProperty(notice, "kind"),
    readOwnDataProperty(notice, "serviceId"),
  );
  return known && getProjectNoticeLevel(known.kind) === level ? known : null;
}

const HEAD_COMMIT_TOKEN_PATTERN = /^[a-f0-9]{48}$/;

/**
 * Copy a worker's head registrations into host-owned plain records, or return
 * `null` when they are malformed. `undefined` means none were sent. Payload
 * contents are validated later by the managed-head parser, under the same
 * budgets as a host render.
 */
function copyIsolatedHeadRegistrations(
  value: unknown,
): IsolatedHeadRegistration[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ISOLATED_HEAD_REGISTRATIONS) return null;
  const copied: IsolatedHeadRegistration[] = [];
  const tokens = new Set<string>();
  let payloadChars = 0;
  for (let index = 0; index < value.length; index++) {
    const entry = readOwnDataProperty(value, String(index));
    if (entry === null || typeof entry !== "object") return null;
    const token = readOwnDataProperty(entry, "token");
    const payload = readOwnDataProperty(entry, "payload");
    if (
      typeof token !== "string" || !HEAD_COMMIT_TOKEN_PATTERN.test(token) || tokens.has(token) ||
      typeof payload !== "string"
    ) {
      return null;
    }
    payloadChars += payload.length;
    if (payloadChars > MAX_ISOLATED_HEAD_PAYLOAD_CHARS) return null;
    tokens.add(token);
    copied.push({ token, payload });
  }
  return copied;
}

function isSSRWireMessage(value: unknown): value is SSRWireMessage {
  if (value === null || typeof value !== "object") return false;
  const prototype = getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const type = readOwnDataProperty(value, "type");
  return type === "stream-frame" ||
    type === "stream-end" ||
    type === "ssr-output-limit" ||
    type === "ssr-wire-result" ||
    type === "ssr-wire-error";
}

function hasValidSSRWireEnvelope(
  message: SSRWireMessage,
  id: string,
  state: SSRWireState,
): boolean {
  const messageId = readOwnDataProperty(message, "id");
  const generation = readOwnDataProperty(message, "generation");
  const token = readOwnDataProperty(message, "token");
  const sequence = readOwnDataProperty(message, "sequence");
  return messageId === id &&
    generation === state.generation &&
    token === state.token &&
    typeof sequence === "number" &&
    Number.isSafeInteger(sequence) &&
    sequence >= 0 &&
    sequence <= MAX_WORKER_SSR_OUTPUT_CHUNKS &&
    sequence === state.expectedSequence;
}

/**
 * Copy an untrusted worker view into a fixed, offset-zero ArrayBuffer.
 *
 * A view backed by SharedArrayBuffer or a resizable ArrayBuffer is rejected:
 * either could change after accounting. Offset views over large fixed buffers
 * are accepted, but only their visible bytes are retained.
 */
function copyTightFixedWorkerFrame(value: unknown): Uint8Array {
  if (
    value === null ||
    typeof value !== "object" ||
    getPrototypeOf(value) !== uint8ArrayPrototype ||
    !typedArrayBufferGetter ||
    !typedArrayByteLengthGetter ||
    !typedArrayByteOffsetGetter ||
    !arrayBufferByteLengthGetter
  ) {
    throw new TypeError("Worker returned a non-native isolated SSR frame");
  }

  const buffer = apply(typedArrayBufferGetter, value, []) as unknown;
  if (
    buffer === null ||
    typeof buffer !== "object" ||
    getPrototypeOf(buffer) !== arrayBufferPrototype
  ) {
    throw new TypeError("Worker returned a shared isolated SSR frame");
  }
  if (
    arrayBufferResizableGetter &&
    apply(arrayBufferResizableGetter, buffer, []) === true
  ) {
    throw new TypeError("Worker returned a resizable isolated SSR frame");
  }

  const byteLength = apply(typedArrayByteLengthGetter, value, []) as number;
  const byteOffset = apply(typedArrayByteOffsetGetter, value, []) as number;
  const bufferByteLength = apply(arrayBufferByteLengthGetter, buffer, []) as number;
  if (
    !Number.isSafeInteger(byteLength) ||
    !Number.isSafeInteger(byteOffset) ||
    byteLength < 0 ||
    byteOffset < 0 ||
    byteOffset > bufferByteLength ||
    byteLength > bufferByteLength - byteOffset
  ) {
    throw new TypeError("Worker returned an invalid isolated SSR frame view");
  }

  const source = value as Uint8Array;
  const copy = new Uint8Array(byteLength);
  apply(setBytes, copy, [source]);
  return copy;
}

function isSerializedWorkerError(value: unknown): value is SerializedError {
  return value !== null &&
    typeof value === "object" &&
    typeof readOwnDataProperty(value, "name") === "string" &&
    typeof readOwnDataProperty(value, "message") === "string";
}

/**
 * Status of a project worker.
 */
export type WorkerStatus = "idle" | "busy" | "crashed" | "terminated";

function expectedResponseTypes(request: WorkerRequest): readonly string[] {
  switch (request.type) {
    case "execute-app-route":
    case "execute-pages-route":
      return ["result", "agent-handoff", "prepared-module-capacity", "error"];
    case "inspect-api-route-methods":
      return ["api-route-methods", "prepared-module-capacity", "error"];
    case "fetch-data":
      // A prepared page module can hit the same retained-module capacity as a
      // prepared API route; the legacy path-import shape never can.
      return request.module === undefined
        ? ["data-result", "error"]
        : ["data-result", "prepared-module-capacity", "error"];
    case "render-ssr":
      return ["ssr-wire-result", "ssr-wire-error", "ssr-output-limit"];
    case "run-work":
      return ["work-result", "prepared-module-capacity", "error"];
    default:
      // Runtime callers can still cross the TypeScript boundary. The worker
      // owns validation and reports unknown request kinds as a typed error.
      return ["error"];
  }
}

export class ProjectWorker {
  readonly projectId: string;

  private worker: Worker | ProjectRunnerProcess | null = null;
  /** Runs work in the context of the request that created the worker. */
  private readonly runInContext = captureRequestContext();
  private controlPort: MessagePort | null = null;
  private workerGeneration: string | null = null;
  private readonly pending = new PendingRequests();
  /** The runners that said they load a page, or answered for one. */
  private readonly pageWorkers = new WeakSet<object>();
  /** Logs of the last requests, whose project code can print after its result. */
  private readonly recentConsoles = new Map<
    string,
    Pick<PendingRequest, "consoleLogger" | "consoleProject" | "consoleProjectSlug">
  >();
  /** Cancelled work whose project code still runs, by request id. */
  private readonly lingeringWork = new Map<string, () => void>();
  private streamHandlers = new Map<string, StreamHandler>();
  private idleListeners = new Set<() => void>();
  private suppressIdleNotifications = false;
  private requestTimeoutMs: number;
  private readonly routeStreamLimits: RouteStreamLimits;
  private readonly permissions: Readonly<WorkerPermissions>;
  private readonly assertReadScopeGenerationConfined: () => void;
  private workerScriptUrl?: string;
  private readonly runner: "worker" | "process";
  private readonly runnerSpares: ProjectWorkerOptions["runnerSpares"];
  private readonly isolatedSsrRendererModuleUrl?: string;
  private readonly reactModuleUrl?: string;
  private readonly rendersPagesOnly: boolean;
  private egressResolveHost?: ResolveWorkerHost;
  private readonly allowInternalEgress: boolean;
  private egressBroker: WorkerEgressBroker | null = null;
  private readonly renderGate: ProvisionalRenderGate | undefined;
  private shutdownPromise: Promise<void> | null = null;
  private _requestCount = 0;
  private _lastActivityAt = Date.now();
  private _status: WorkerStatus = "idle";

  constructor(options: ProjectWorkerOptions) {
    this.projectId = options.projectId;
    this.permissions = snapshotWorkerPermissions(options.permissions);
    this.assertReadScopeGenerationConfined = createWorkerReadScopeGenerationAudit(
      this.permissions.read,
    );
    this.requestTimeoutMs = requireRequestTimeoutMs(options.requestTimeoutMs);
    this.routeStreamLimits = { ...DEFAULT_ROUTE_STREAM_LIMITS, ...options.routeStreamLimits };
    this.workerScriptUrl = options.workerScriptUrl;
    this.runner = options.runner === "process" ? "process" : "worker";
    this.runnerSpares = options.runnerSpares;
    this.rendersPagesOnly = options.rendersPagesOnly === true;
    this.isolatedSsrRendererModuleUrl = options.isolatedSsrRendererModuleUrl === undefined
      ? undefined
      : validateIsolatedSsrRendererModuleUrl(options.isolatedSsrRendererModuleUrl);
    this.reactModuleUrl = options.reactRenderer?.moduleUrl;
    this.egressResolveHost = options.egressResolveHost;
    if (typeof options.allowInternalEgress !== "boolean") {
      throw new TypeError("Project worker allowInternalEgress must be a boolean");
    }
    this.allowInternalEgress = options.allowInternalEgress;
    const { onProvisionalClose } = options;
    this.renderGate = onProvisionalClose && this.runner === "process"
      ? new ProvisionalRenderGate({
        onClose: onProvisionalClose,
        onRefused: (reason) =>
          this.runInContext(() =>
            logger.warn("Worker request refused for a provisional render", { reason })
          ),
      })
      : undefined;
  }

  get status(): WorkerStatus {
    return this._status;
  }

  /**
   * Resident memory of this worker's runner process in bytes, or undefined
   * when the worker has no connected runner process. Throws when a connected
   * runner has stopped reporting its memory.
   */
  readRunnerMemoryBytes(): number | undefined {
    return this.worker instanceof ProjectRunnerProcess ? this.worker.readMemoryBytes() : undefined;
  }

  /**
   * Resident memory this worker's runner process has taken on since it
   * connected, in bytes, or undefined when the worker has no connected runner
   * process. Throws when a connected runner has stopped reporting its memory.
   */
  readRunnerMemoryGrowthBytes(): number | undefined {
    return this.worker instanceof ProjectRunnerProcess
      ? this.worker.readMemoryGrowthBytes()
      : undefined;
  }

  /**
   * CPU time this worker's runner process has used since it started, in
   * milliseconds, or undefined when the worker runs in the host process.
   * Throws when a runner has stopped reporting.
   */
  readRunnerCpuMs(): number | undefined {
    return this.worker instanceof ProjectRunnerProcess ? this.worker.readCpuMs() : undefined;
  }

  get requestCount(): number {
    return this._requestCount;
  }

  get lastActivityAt(): number {
    return this._lastActivityAt;
  }

  get hasPendingRequests(): boolean {
    return this.pending.size > 0 || this.streamHandlers.size > 0;
  }

  /** Subscribe to the transition where all worker protocol work has settled. */
  onIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.idleListeners.delete(listener);
    };
  }

  /**
   * Start the worker. Idempotent — safe to call if already running.
   */
  start(): void {
    if (this.worker) return;
    if (this.shutdownPromise) {
      throw INVALID_ARGUMENT.create({
        message: "A terminated project worker cannot be restarted",
      });
    }
    if (this.workerScriptUrl && this.permissions.net) {
      throw INVALID_ARGUMENT.create({
        message: "Custom project worker scripts cannot use unrestricted network permissions",
      });
    }
    if (this.workerScriptUrl && this.runner === "process") {
      throw INVALID_ARGUMENT.create({
        message: "Custom project worker scripts cannot run in a runner process",
      });
    }

    this.assertReadScopeGenerationConfined();

    const allowInternalEgress = this.allowInternalEgress;
    let workerPermissions: Readonly<ScopedWorkerPermissions> = this.permissions;
    // A runner process is taken first: its broker sockets live in the runner's
    // own socket directory, the one place a sandboxed runner can reach.
    const runnerProcess = this.runner === "process"
      ? this.runnerSpares?.take() ?? new ProjectRunnerProcess({})
      : undefined;
    if (this.permissions.net === true) {
      // A runner process reaches the broker through socket files, so it needs
      // no internet socket of its own. Deno asks for read and write permission
      // on a socket file it connects to.
      try {
        this.egressBroker = startWorkerEgressBroker(
          { allowInternalEgress, resolveHost: this.egressResolveHost },
          undefined,
          runnerProcess ? "unix" : "tcp",
          runnerProcess?.reserveSocketDirectory(),
          this.renderGate,
          (target) => this.nameToolCall(target),
        );
      } catch (error) {
        runnerProcess?.terminate();
        throw error;
      }
      const { netAllowlist, socketPaths } = this.egressBroker.config;
      workerPermissions = freezeObject({
        ...this.permissions,
        net: snapshotPermissionScope(netAllowlist, "net"),
        ...(socketPaths.length === 0 ? {} : {
          read: this.permissions.read === true
            ? true
            : freezeObject([...(this.permissions.read || []), ...socketPaths]),
          write: this.permissions.write || freezeObject([...socketPaths]),
        }),
      });
    }

    try {
      const workerUrl = this.getWorkerScriptUrl();
      const workerOptions: ExtendedWorkerOptions = {
        type: "module",
        name: "project-worker",
        deno: { permissions: workerPermissions },
      };

      if (runnerProcess) runnerProcess.adopt(workerPermissions);
      this.worker = runnerProcess ?? new Worker(workerUrl, workerOptions);
      this.workerGeneration = crypto.randomUUID();
      const startedWorker = this.worker;
      this._status = "idle";

      if (this.workerScriptUrl && startedWorker instanceof Worker) {
        startedWorker.onmessage = (event: MessageEvent) => {
          if (this.worker !== startedWorker) return;
          this.handleMessage(event.data);
        };
        apply(eventTargetAddEventListener, startedWorker, [
          "messageerror",
          () => {
            if (this.worker !== startedWorker) return;
            this.failWorker("crashed", "Worker message could not be deserialized");
          },
        ]);
      } else {
        const channel = new NativeMessageChannel();
        this.controlPort = channel.port1;
        const controlPort = this.controlPort;
        apply(eventTargetAddEventListener, controlPort, [
          "message",
          (event: MessageEvent) => {
            if (this.controlPort !== controlPort || this.worker !== startedWorker) return;
            this.handleMessage(event.data);
          },
        ]);
        apply(eventTargetAddEventListener, controlPort, [
          "messageerror",
          () => {
            if (this.controlPort !== controlPort || this.worker !== startedWorker) return;
            this.failWorker("crashed", "Worker control message could not be deserialized");
          },
        ]);
        apply(messagePortStart, controlPort, []);

        postWorkerMessage(
          startedWorker,
          {
            type: "initialize-egress",
            ...(this.isolatedSsrRendererModuleUrl === undefined
              ? {}
              : { rendererModuleUrl: this.isolatedSsrRendererModuleUrl }),
            ...(this.reactModuleUrl === undefined ? {} : { reactModuleUrl: this.reactModuleUrl }),
            ...(this.rendersPagesOnly ? { rendersPagesOnly: true } : {}),
            options: {
              allowInternalEgress,
              socksProxy: this.egressBroker?.config.socksProxy,
              httpBroker: this.egressBroker?.config.httpBroker,
            },
            controlPort: channel.port2,
          },
          [channel.port2],
        );
      }

      startedWorker.onerror = (event: Event) => {
        apply(eventPreventDefault, event, []);
        if (this.worker !== startedWorker) return;
        this.runInContext(() => logger.error("Worker error"));
        this.failWorker("crashed", "Worker crashed");
      };
    } catch (error) {
      // A runner that never became this worker's still holds its directory.
      runnerProcess?.terminate();
      void this.beginShutdown("terminated", "Worker startup failed");
      throw error;
    }

    logger.debug("Worker started");
  }

  /**
   * Execute a request in this worker. Returns a typed response.
   *
   * An API route that streams its response resolves with a `route-stream`
   * result as soon as the response head arrives. The request stays pending,
   * with its host services, until that body ends, fails or is cancelled.
   */
  execute(
    request: WorkerRequest,
    options: ProjectWorkerExecuteOptions = {},
  ): Promise<WorkerResponse> {
    let requestId: string;
    try {
      requestId = requireWorkerRequestId(request.id);
    } catch (error) {
      return Promise.reject(error);
    }
    return withSpan(
      "worker.execute",
      () => {
        if (!this.worker || this._status === "crashed" || this._status === "terminated") {
          return Promise.reject(
            UNKNOWN_ERROR.create({ detail: `Worker not available (status: ${this._status})` }),
          );
        }
        this.assertReadScopeGenerationConfined();
        if (this.pending.has(requestId) || this.lingeringWork.has(requestId)) {
          return Promise.reject(UNKNOWN_ERROR.create({ detail: "Duplicate worker request id" }));
        }
        if (request.type === "render-ssr" && request.delivery !== "string") {
          return Promise.reject(
            INVALID_ARGUMENT.create({
              detail: "ProjectWorker.execute requires string SSR delivery",
            }),
          );
        }
        const { provisional } = options;
        if (provisional && (request.type !== "render-ssr" || !this.renderGate)) {
          return Promise.reject(
            INVALID_ARGUMENT.create({ detail: "This worker takes no provisional render" }),
          );
        }
        const signal = isCancellableRequest(request) ? options.signal : undefined;
        if (signal?.aborted) {
          const reason: unknown = signal.reason;
          return Promise.reject(reason instanceof Error ? reason : new Error(String(reason)));
        }

        this._requestCount++;
        this._lastActivityAt = Date.now();
        this._status = "busy";

        return new Promise<WorkerResponse>((resolve, reject) => {
          const ssr = request.type === "render-ssr" ? this.createSSRWireState("string") : undefined;
          const timeoutMs = request.type === "run-work"
            ? requireRequestTimeoutMs(request.timeoutMs)
            : this.requestTimeoutMs;
          const timer = setTimeout(() => {
            const timeoutError = TIMEOUT_ERROR.create({
              detail: `Worker request timed out after ${timeoutMs}ms`,
            });
            if (request.type === "run-work") {
              // Only this request is late. The worker's other work keeps running.
              this.pending.get(requestId)?.route?.cancel(timeoutError);
              return;
            }
            this.pending.delete(requestId);
            this.terminate();
            reject(timeoutError);
          }, timeoutMs);

          const traceparent = getActiveTraceparent();
          const entry: PendingRequest = {
            resolve,
            reject,
            timer,
            expectedTypes: expectedResponseTypes(request),
            consoleProject: getRequestContext()?.projectId ?? this.projectId,
            consoleProjectSlug: getRequestContext()?.projectSlug,
            consoleLogger: hasRequestConsole(request)
              ? getRequestLogger()?.child({
                ...(traceparent
                  ? { trace_id: traceparent.split("-")[1], span_id: traceparent.split("-")[2] }
                  : {}),
                ...getConsoleCaptureFields(),
                event_kind: "route_console",
                user_visible: "true",
              })
              : undefined,
            ssr,
            hostServices: options.hostServices,
            nameToolCall: options.nameToolCall,
            activeHostCalls: 0,
          };
          if (isCancellableRequest(request)) {
            entry.route = this.openRouteRequest(requestId, entry, options);
            entry.isWork = request.type === "run-work";
          }
          this.pending.set(requestId, entry);
          if (entry.consoleLogger) this.rememberConsole(requestId, entry);
          try {
            if (provisional) this.renderGate?.add(provisional, this.runsProjectCode(this.worker));
            if (ssr) this.postSSRExecutionOpen(requestId, ssr);
            this.postToWorker(
              hasRequestConsole(request)
                ? {
                  ...request,
                  ...(provisional ? { renderMark: provisional.mark } : {}),
                  consoleLevelMask: entry.consoleLogger ? getWorkerConsoleLevelMask() : 0,
                }
                : request,
            );
          } catch {
            clearTimeout(timer);
            this.pending.delete(requestId);
            const sendError = UNKNOWN_ERROR.create({
              detail: "Worker request could not be sent",
            });
            this.failWorker("crashed", "Worker control channel failed");
            reject(sendError);
          }
        });
      },
      {
        "worker.requestType": request.type,
      },
    );
  }

  /**
   * Execute a streaming request. Returns a ReadableStream that yields
   * chunks as they arrive from the Worker via postMessage.
   *
   * Each execution uses an authenticated, sequenced one-credit protocol. A
   * string result is never accepted after streaming delivery begins.
   */
  executeStream(request: WorkerRequest): ReadableStream<Uint8Array> {
    const requestId = requireWorkerRequestId(request.id);
    if (request.type !== "render-ssr" || request.delivery !== "stream") {
      throw INVALID_ARGUMENT.create({
        detail: "ProjectWorker.executeStream requires streaming SSR delivery",
      });
    }
    if (!this.worker || this._status === "crashed" || this._status === "terminated") {
      throw UNKNOWN_ERROR.create({ detail: `Worker not available (status: ${this._status})` });
    }
    this.assertReadScopeGenerationConfined();

    if (this.pending.has(requestId) || this.streamHandlers.has(requestId)) {
      throw UNKNOWN_ERROR.create({ detail: "Duplicate worker request id" });
    }

    this._requestCount++;
    this._lastActivityAt = Date.now();
    this._status = "busy";

    const state = this.createSSRWireState("stream");
    let cancelRequest: (() => void) | undefined;
    let grantCreditForDemand: (() => void) | undefined;

    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          let settled = false;
          const clearRegistration = () => {
            clearTimeout(timer);
            this.streamHandlers.delete(requestId);
            this.pending.delete(requestId);
          };

          const settle = (
            outcome: "close" | "error" | "cancel",
            error?: Error,
            retireWorker = false,
          ) => {
            if (settled) return;
            settled = true;
            state.terminal = true;
            clearRegistration();
            if (outcome === "close") {
              controller.close();
            } else if (outcome === "error") {
              controller.error(
                error ??
                  UNKNOWN_ERROR.create({ detail: "Isolated SSR stream failed" }),
              );
            }
            if (retireWorker) {
              this.failWorker(
                "terminated",
                error?.message ?? "Isolated SSR stream was cancelled",
              );
            } else {
              this.updateIdleStatus();
            }
          };

          const timer = setTimeout(() => {
            const timeoutError = TIMEOUT_ERROR.create({
              detail: `Worker stream timed out after ${this.requestTimeoutMs}ms`,
            });
            settle("error", timeoutError, true);
          }, this.requestTimeoutMs);

          const grantCredit = () => {
            if (
              settled ||
              state.terminal ||
              !state.frameBuffered ||
              state.creditAvailable
            ) {
              return;
            }
            if ((controller.desiredSize ?? 0) <= 0) return;

            // State changes before posting so repeated pull() calls cannot
            // manufacture more than one credit for this sequence.
            state.frameBuffered = false;
            state.creditAvailable = true;
            try {
              this.postToWorker(
                {
                  type: "stream-credit",
                  id: requestId,
                  generation: state.generation,
                  token: state.token,
                  sequence: state.expectedSequence,
                } satisfies WorkerStreamCredit,
              );
            } catch {
              settle(
                "error",
                UNKNOWN_ERROR.create({
                  detail: "Worker stream credit could not be sent",
                }),
                true,
              );
            }
          };
          grantCreditForDemand = grantCredit;

          cancelRequest = () => {
            // No worker-side cancel RPC exists. Retiring the worker is the only
            // boundary that guarantees project rendering stops when the
            // downstream consumer disconnects.
            settle("cancel", undefined, true);
          };

          this.streamHandlers.set(requestId, {
            state,
            onFrame: (chunk) => {
              if (settled) return;

              const chunkBytes = chunk.byteLength;
              state.outputFrames += 1;
              if (state.outputFrames > MAX_WORKER_SSR_OUTPUT_CHUNKS) {
                settle("error", createSSROutputChunkLimitError(), true);
                return;
              }
              if (
                chunkBytes === 0 ||
                chunkBytes > MAX_WORKER_SSR_CHUNK_BYTES
              ) {
                settle(
                  "error",
                  UNKNOWN_ERROR.create({
                    detail: "Worker returned an invalid isolated SSR frame size",
                  }),
                  true,
                );
                return;
              }
              if (
                chunkBytes > MAX_WORKER_SSR_OUTPUT_BYTES - state.outputBytes
              ) {
                settle("error", createSSROutputByteLimitError(), true);
                return;
              }
              state.outputBytes += chunkBytes;

              // copyTightFixedWorkerFrame() guarantees this queue never retains
              // an offset, oversized, shared, or resizable backing allocation.
              controller.enqueue(chunk);
              state.frameBuffered = true;
              grantCredit();
            },
            onEnd: () => {
              settle("close");
            },
            onError: (error: Error) => {
              settle("error", error);
            },
          });

          this.pending.set(requestId, {
            resolve: () => {
              settle(
                "error",
                UNKNOWN_ERROR.create({
                  detail: "Worker returned a non-stream response for streaming SSR",
                }),
                true,
              );
            },
            reject: (error) => {
              settle("error", error);
            },
            timer,
            expectedTypes: expectedResponseTypes(request),
            ssr: state,
            activeHostCalls: 0,
          });

          try {
            this.postSSRExecutionOpen(requestId, state);
            this.postToWorker(request);
          } catch {
            const sendError = UNKNOWN_ERROR.create({
              detail: "Worker stream request could not be sent",
            });
            settle("error", sendError, true);
          }
        },
        pull: () => {
          grantCreditForDemand?.();
        },
        cancel: () => {
          cancelRequest?.();
        },
      },
      {
        highWaterMark: 1,
        size: () => 1,
      },
    );
  }

  /**
   * Health check — send a ping and wait for pong.
   */
  async isHealthy(timeoutMs = 5_000): Promise<boolean> {
    if (!this.worker || this._status === "crashed" || this._status === "terminated") {
      return false;
    }

    const id = crypto.randomUUID();

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
      }, timeoutMs);

      this.pending.set(id, {
        resolve: () => {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(true);
        },
        reject: () => {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(false);
        },
        timer,
        expectedTypes: ["pong"],
        activeHostCalls: 0,
      });

      try {
        this.postToWorker({ type: "ping", id });
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        this.failWorker("crashed", "Worker health message could not be sent");
        resolve(false);
      }
    });
  }

  /**
   * Clear the worker's module cache. Used for dev mode hot reload.
   */
  clearModuleCache(): void {
    if (!this.worker || this._status === "crashed" || this._status === "terminated") return;
    // ESM imports cannot be evicted from an existing worker isolate. Retiring
    // the worker is the only honest invalidation boundary for file-based data
    // and SSR modules.
    this.terminate();
  }

  /**
   * Terminate the worker. Rejects all pending requests.
   */
  terminate(): void {
    void this.shutdown();
    this.runInContext(() => logger.debug("Worker terminated"));
  }

  /**
   * Terminate the worker and wait until all worker-owned resources are closed.
   *
   * The returned promise is single-flight and never rejects: teardown failures
   * are logged after every close attempt, while callers still receive a
   * deterministic quiescence boundary.
   */
  shutdown(): Promise<void> {
    return this.beginShutdown("terminated", "Worker terminated");
  }

  // -----------------------------------------------------------------------
  // Private
  // -----------------------------------------------------------------------

  private createSSRWireState(delivery: "string" | "stream"): SSRWireState {
    if (!this.workerGeneration) {
      throw UNKNOWN_ERROR.create({ detail: "Worker generation is not available" });
    }
    return {
      generation: this.workerGeneration,
      token: crypto.randomUUID(),
      delivery,
      expectedSequence: 0,
      creditAvailable: true,
      frameBuffered: false,
      terminal: false,
      outputBytes: 0,
      outputFrames: 0,
    };
  }

  private postSSRExecutionOpen(id: string, state: SSRWireState): void {
    this.postToWorker(
      {
        type: "ssr-execution-open",
        id,
        generation: state.generation,
        token: state.token,
        delivery: state.delivery,
      } satisfies WorkerSSRExecutionOpen,
    );
  }

  /** Bind the streaming state of one route request to this worker. */
  private openRouteRequest(
    id: string,
    entry: PendingRequest,
    options: ProjectWorkerExecuteOptions,
  ): RouteRequestStream {
    const settleCaller = entry.reject;
    const route: RouteRequestStream = new RouteRequestStream(id, this.routeStreamLimits, {
      post: (message) => this.postToWorker(message),
      copyFrame: copyTightFixedWorkerFrame,
      resolve: (response) => {
        clearTimeout(entry.timer);
        // From here on a worker failure ends the body, not the settled call.
        entry.reject = (error) => route.fail(error);
        entry.resolve(response);
      },
      reject: (error) => {
        clearTimeout(entry.timer);
        settleCaller(error);
      },
      release: () => {
        if (this.pending.get(id) !== entry) return;
        this.pending.delete(id);
        this.updateIdleStatus();
      },
      fail: (reason) => this.failWorker("crashed", reason),
      linger: () => {
        const settled = Promise.withResolvers<void>();
        this.lingeringWork.set(id, settled.resolve);
        options.onWorkLingers?.(settled.promise);
      },
      breach: (kind) => {
        const error = options.onStreamBreach?.(kind) ?? createStreamBreachError(kind);
        this.terminate();
        return error;
      },
    }, options.signal);
    return route;
  }

  private postToWorker(message: unknown): void {
    if (this.controlPort) {
      apply(messagePortPostMessage, this.controlPort, [message]);
      return;
    }
    if (!this.worker) {
      throw UNKNOWN_ERROR.create({ detail: "Worker not available" });
    }
    postWorkerMessage(this.worker, message);
  }

  private failWorker(status: "crashed" | "terminated", reason: string): void {
    void this.beginShutdown(status, reason);
  }

  private beginShutdown(
    status: "crashed" | "terminated",
    reason: string,
  ): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;

    const completion = Promise.withResolvers<void>();
    this.shutdownPromise = completion.promise;
    this.renderGate?.workerEnds();
    const cutOff = this.renderGate?.activeWrites ?? 0;
    if (cutOff > 0) {
      this.runInContext(() =>
        logger.warn("Worker stopped while a rendered page was sending requests", { cutOff })
      );
    }

    const worker = this.worker;
    const egressBroker = this.egressBroker;
    const hadActiveWork = this._status === "busy" ||
      this.pending.size !== 0 ||
      this.streamHandlers.size !== 0;
    this.worker = null;
    this.workerGeneration = null;
    this.egressBroker = null;
    this._status = status;

    this.suppressIdleNotifications = true;
    try {
      this.rejectAllPending(reason);
    } finally {
      this.suppressIdleNotifications = false;
    }

    if (worker) {
      try {
        worker.terminate();
      } catch (error) {
        this.runInContext(() => logger.debug("Worker terminate failed", { error }));
      }
    }

    this.closeControlPort();
    if (egressBroker) {
      try {
        egressBroker.close();
      } catch (error) {
        this.runInContext(() => logger.debug("Worker egress broker close failed", { error }));
      }
    }
    if (hadActiveWork) this.notifyIdleListeners();

    // A runner process has ended only once the process itself has exited.
    const runnerClosed = worker instanceof ProjectRunnerProcess ? worker.closed : Promise.resolve();
    if (!egressBroker) {
      void runnerClosed.then(() => completion.resolve());
      return completion.promise;
    }

    void egressBroker.closed.then(
      () => runnerClosed,
      (error) => {
        this.runInContext(() => logger.debug("Worker egress broker shutdown failed", { error }));
        return runnerClosed;
      },
    ).then(() => completion.resolve());
    return completion.promise;
  }

  /**
   * Whether a request can have reached project code: a runner says so before it loads a page.
   * That only tells failures apart. It proves nothing, because it comes from the runner.
   */
  private runsProjectCode(worker: Worker | ProjectRunnerProcess | null): () => boolean {
    return () => !(worker instanceof ProjectRunnerProcess) || this.pageWorkers.has(worker);
  }

  private closeControlPort(): void {
    if (!this.controlPort) return;
    try {
      apply(messagePortClose, this.controlPort, []);
    } catch {
      // Worker termination still closes the underlying transport.
    }
    this.controlPort = null;
  }

  private getWorkerScriptUrl(): string {
    if (this.workerScriptUrl) return this.workerScriptUrl;
    // The binary build explicitly includes this module in its VFS.
    return import.meta.resolve("./worker-script.ts");
  }

  private rememberConsole(
    id: string,
    { consoleLogger, consoleProject, consoleProjectSlug }: PendingRequest,
  ): void {
    if (this.recentConsoles.size >= MAX_RECENT_CONSOLES) {
      this.recentConsoles.delete(this.recentConsoles.keys().next().value!);
    }
    this.recentConsoles.set(id, { consoleLogger, consoleProject, consoleProjectSlug });
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== "object" || data === null) {
      this.failWorker("crashed", "Worker returned an invalid control message");
      return;
    }
    const type = readOwnDataProperty(data, "type");
    if (typeof type !== "string") {
      this.failWorker("crashed", "Worker returned an invalid control message");
      return;
    }

    if (type === "worker-exit") {
      this.terminate();
      return;
    }

    // An answer counts too: the worker has started and dealt with the page.
    const isSSRMessage = isSSRWireMessage(data);
    if ((type === "page-code" || isSSRMessage) && this.worker) this.pageWorkers.add(this.worker);
    if (type === "page-code") return;

    if (type === "pong") {
      const id = readOwnDataProperty(data, "id");
      if (typeof id !== "string") {
        this.failWorker("crashed", "Worker returned an invalid health response");
        return;
      }
      const pending = this.pending.get(id);
      if (pending) {
        if (!apply(arrayIncludes, pending.expectedTypes, ["pong"])) {
          this.failWorker("crashed", "Worker returned a response for the wrong request type");
          return;
        }
        clearTimeout(pending.timer);
        pending.resolve(data as WorkerResponse);
        this.pending.delete(id);
      }
      return;
    }

    if (isSSRMessage) {
      this.handleSSRWireMessage(data);
      return;
    }

    if (type === "route-console") {
      const id = readOwnDataProperty(data, "id");
      const level = readOwnDataProperty(data, "level");
      const message = readOwnDataProperty(data, "message");
      if (
        typeof id !== "string" || typeof message !== "string" ||
        message.length > WORKER_CONSOLE_MESSAGE_LIMIT ||
        (level !== "debug" && level !== "info" && level !== "warn" && level !== "error")
      ) return;
      const pending = this.pending.get(id) ?? this.recentConsoles.get(id);
      const requestLogger = pending?.consoleLogger;
      if (!requestLogger || getWorkerConsoleLevelMask() === 0) return;
      const project = pending?.consoleProject ?? this.projectId;
      const limited = readOwnDataProperty(data, "limited");
      if (limited !== undefined && limited !== true) return;
      if (limited && (level !== "warn" || message !== WORKER_CONSOLE_LIMIT_MESSAGE)) return;
      const notice = readProjectNotice(readOwnDataProperty(data, "notice"), level);
      if (notice === null) return;
      const isLogged = isWorkerConsoleLevelEnabled(level);
      // Other workers of the project share this budget.
      const accepted = projectConsoleBudget.take(
        project,
        undefined,
        isLogged ? undefined : WORKER_CONSOLE_UNLOGGED_LIMIT,
      );
      if (!accepted && !isLogged) return;
      if (limited || !accepted) {
        if (projectConsoleBudget.warnOnce(project)) {
          requestLogger.warn(WORKER_CONSOLE_LIMIT_MESSAGE);
        }
        return;
      }
      if (notice) {
        const projectSlug = pending?.consoleProjectSlug;
        writeProjectNotice(notice, { projectId: project, projectSlug });
        return;
      }
      requestLogger[getLoggedLevel(level)](message);
      return;
    }

    if (type === "host-call") {
      this.handleHostCall(data as Readonly<Record<string, unknown>>);
      return;
    }

    const id = readOwnDataProperty(data, "id");
    if (typeof id !== "string") {
      this.failWorker("crashed", "Worker returned an invalid control response");
      return;
    }
    if (type === "work-settled") {
      this.lingeringWork.get(id)?.();
      this.lingeringWork.delete(id);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      if (isRouteStreamMessageType(type)) {
        this.failWorker("crashed", "Worker sent a response stream message for no open request");
        return;
      }
      this.runInContext(() =>
        logger.warn("Received response for unknown request", {
          responseType: type,
        })
      );
      return;
    }
    if (pending.ssr) {
      this.failWorker("crashed", "Worker mixed the generic and isolated SSR protocols");
      return;
    }
    if (pending.route?.accept(type, data)) return;
    if (!apply(arrayIncludes, pending.expectedTypes, [type])) {
      this.failWorker("crashed", "Worker returned a response for the wrong request type");
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(id);
    this.updateIdleStatus();

    pending.resolve(data as WorkerResponse);
  }

  /**
   * Run a host service for a request that is still running in this worker.
   *
   * The service comes from the request's own `hostServices`, which the host
   * built for that request. A call for a request that has settled is dropped;
   * an unknown service or too many calls in flight is answered as a failure.
   * The service's signal aborts when the request ends, however it ends.
   */
  private handleHostCall(message: Readonly<Record<string, unknown>>): void {
    const id = readOwnDataProperty(message, "id");
    const callId = readOwnDataProperty(message, "callId");
    const service = readOwnDataProperty(message, "service");
    if (
      typeof id !== "string" ||
      typeof callId !== "string" || callId.length === 0 ||
      callId.length > MAX_WORKER_HOST_CALL_NAME_CHARS ||
      typeof service !== "string" || service.length === 0 ||
      service.length > MAX_WORKER_HOST_CALL_NAME_CHARS
    ) {
      this.failWorker("crashed", "Worker sent an invalid host service call");
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;

    const startedWorker = this.worker;
    const reply = (ok: boolean, value?: unknown): void => {
      if (this.worker !== startedWorker || this.pending.get(id) !== pending) return;
      const result: WorkerHostCallResult = ok
        ? { type: "host-call-result", id, callId, ok: true, value }
        : { type: "host-call-result", id, callId, ok: false };
      try {
        this.postToWorker(result);
      } catch {
        if (!ok) {
          this.failWorker("crashed", "Worker control channel failed");
          return;
        }
        // The service returned a value that cannot be cloned.
        reply(false);
      }
    };

    const services = pending.hostServices;
    const handler = services && Object.hasOwn(services, service) ? services[service] : undefined;
    if (
      typeof handler !== "function" ||
      pending.activeHostCalls >= MAX_WORKER_HOST_CALLS_PER_REQUEST
    ) {
      reply(false);
      return;
    }

    pending.activeHostCalls++;
    pending.hostCallAbort ??= new AbortController();
    const { signal } = pending.hostCallAbort;
    const payload = readOwnDataProperty(message, "payload");
    void (async () => {
      try {
        const value = await handler(payload, { signal });
        pending.activeHostCalls--;
        reply(true, value);
      } catch {
        pending.activeHostCalls--;
        this.runInContext(() => logger.warn("Host service call failed", { service }));
        reply(false);
      }
    })();
  }

  /**
   * A network request does not say which call it is part of. It is certain only while the
   * worker runs its first and only request.
   */
  private nameToolCall(target: URL): string | undefined {
    if (this._requestCount !== 1) return undefined;
    for (const { route, nameToolCall } of this.pending.values()) {
      return route?.isCancelled ? undefined : nameToolCall?.(target);
    }
    return undefined;
  }

  private handleSSRWireMessage(message: SSRWireMessage): void {
    const id = readOwnDataProperty(message, "id");
    if (typeof id !== "string") {
      this.failWorker("crashed", "Worker returned an invalid isolated SSR envelope");
      return;
    }
    const pending = this.pending.get(id);
    const state = pending?.ssr;
    if (!pending || !state || state.terminal) {
      this.failWorker("crashed", "Worker returned a stale isolated SSR message");
      return;
    }
    if (!hasValidSSRWireEnvelope(message, id, state)) {
      this.failWorker("crashed", "Worker returned a mismatched isolated SSR message");
      return;
    }

    if (message.type === "stream-frame") {
      const handler = this.streamHandlers.get(id);
      if (
        state.delivery !== "stream" ||
        !handler ||
        handler.state !== state ||
        !state.creditAvailable ||
        state.frameBuffered
      ) {
        this.failWorker("crashed", "Worker emitted an uncredited isolated SSR frame");
        return;
      }

      let chunk: Uint8Array;
      try {
        chunk = copyTightFixedWorkerFrame(
          readOwnDataProperty(message, "chunk"),
        );
      } catch {
        this.failWorker("crashed", "Worker returned an unsafe isolated SSR frame");
        return;
      }
      state.creditAvailable = false;
      state.expectedSequence += 1;
      handler.onFrame(chunk);
      return;
    }

    if (!state.creditAvailable || state.frameBuffered) {
      this.failWorker("crashed", "Worker emitted an uncredited isolated SSR terminal");
      return;
    }

    if (message.type === "stream-end") {
      const handler = this.streamHandlers.get(id);
      if (
        state.delivery !== "stream" ||
        !handler ||
        handler.state !== state
      ) {
        this.failWorker("crashed", "Worker returned an invalid isolated SSR stream terminal");
        return;
      }
      state.terminal = true;
      handler.onEnd();
      return;
    }

    if (message.type === "ssr-wire-result") {
      if (
        state.delivery !== "string" ||
        state.expectedSequence !== 0 ||
        typeof readOwnDataProperty(message, "html") !== "string"
      ) {
        this.failWorker("crashed", "Worker returned an invalid isolated SSR string terminal");
        return;
      }
      const html = readOwnDataProperty(message, "html") as string;
      const head = copyIsolatedHeadRegistrations(readOwnDataProperty(message, "head"));
      if (head === null) {
        this.failWorker("crashed", "Worker returned invalid isolated page head registrations");
        return;
      }
      state.terminal = true;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (isOversizedSSRHtml(html)) {
        pending.reject(createSSROutputByteLimitError());
        this.failWorker("terminated", "Worker exceeded the isolated SSR output boundary");
        return;
      }
      this.updateIdleStatus();
      const ignoresQuery = readOwnDataProperty(message, "ignoresQuery") === true;
      pending.resolve({
        type: "ssr-result",
        id,
        html,
        ...(head ? { head } : {}),
        ...(ignoresQuery ? { ignoresQuery } : {}),
      });
      return;
    }

    if (message.type === "ssr-output-limit") {
      const limit = readOwnDataProperty(message, "limit");
      if (limit !== "bytes" && limit !== "chunks") {
        this.failWorker("crashed", "Worker returned an invalid isolated SSR output limit");
        return;
      }
      state.terminal = true;
      const error = limit === "bytes"
        ? createSSROutputByteLimitError()
        : createSSROutputChunkLimitError();
      if (state.delivery === "stream") {
        const handler = this.streamHandlers.get(id);
        if (!handler || handler.state !== state) {
          this.failWorker("crashed", "Worker returned an unexpected isolated SSR output limit");
          return;
        }
        handler.onError(error);
      } else {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
        this.updateIdleStatus();
      }
      return;
    }

    if (message.type === "ssr-wire-error") {
      const serialized = readOwnDataProperty(message, "error");
      if (!isSerializedWorkerError(serialized)) {
        this.failWorker("crashed", "Worker returned an invalid isolated SSR error");
        return;
      }
      const controlResult = readOwnDataProperty(message, "controlResult");
      let error = deserializeWorkerError(serialized);
      if (controlResult !== undefined) {
        try {
          const control = validateDataResult(controlResult, "getServerData");
          if (!control.redirect && control.notFound !== true) {
            throw new TypeError("Expected an SSR control result");
          }
          const outcome = control.redirect
            ? redirect(control.redirect.destination, control.redirect.permanent, control)
            : notFound(control);
          error = new Error("Isolated SSR control result", { cause: outcome });
        } catch {
          this.failWorker("crashed", "Worker returned an invalid isolated SSR control result");
          return;
        }
      }
      state.terminal = true;
      if (state.delivery === "stream") {
        const handler = this.streamHandlers.get(id);
        if (!handler || handler.state !== state) {
          this.failWorker("crashed", "Worker returned an unexpected isolated SSR error");
          return;
        }
        handler.onError(error);
      } else {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        this.updateIdleStatus();
        if (controlResult !== undefined) pending.reject(error);
        else {
          pending.resolve({
            type: "error",
            id,
            error: serialized,
            ...(readOwnDataProperty(message, "moduleFailed") === true
              ? { moduleFailed: true }
              : {}),
          });
        }
      }
    }
  }

  private updateIdleStatus(): void {
    if (this.pending.size !== 0 || this.streamHandlers.size !== 0) return;
    if (this._status !== "busy") return;
    this._status = "idle";
    this.notifyIdleListeners();
  }

  private notifyIdleListeners(): void {
    if (
      this.suppressIdleNotifications ||
      this.pending.size !== 0 ||
      this.streamHandlers.size !== 0
    ) {
      return;
    }
    for (const listener of [...this.idleListeners]) {
      try {
        listener();
      } catch {
        // Lifecycle observers cannot interfere with worker cleanup.
      }
    }
  }

  private rejectAllPending(reason: string): void {
    for (const settle of this.lingeringWork.values()) settle();
    this.lingeringWork.clear();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        pending.isWork
          ? PROJECT_WORKER_RESTARTED.create({
            detail: "The project's worker stopped while this request was running",
          })
          : UNKNOWN_ERROR.create({ detail: reason }),
      );
      this.pending.delete(id);
    }

    // Clean up stream handlers
    for (const [id, handler] of this.streamHandlers) {
      handler.onError(UNKNOWN_ERROR.create({ detail: reason }));
      this.streamHandlers.delete(id);
    }
  }
}
