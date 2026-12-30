import type { ProjectChildSelection } from "./project-child-run.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { catalogApprovalPolicy } from "#veryfront/integrations/catalog-tool-definition.ts";
import { MAX_INTEGRATION_CALL_REQUEST_BYTES } from "#veryfront/integrations/limits.ts";
import { toolCallRequestSha256 } from "#veryfront/tool/approval-input-request-gate.ts";
import { sealPlatformRemoteMCPToolSourceFactory } from "#veryfront/tool/platform-source-claim.ts";
import { hash } from "node:crypto";
import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import type { HostedAcceptedChildEvidence } from "./accepted-child-evidence.ts";
import {
  type HostedAcceptedTaskInputEvent,
  snapshotHostedAcceptedTaskInputEvent,
} from "./accepted-task-input.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import {
  type AdmitExecutorToolCall,
  getCurrentToolCallAdmissionReceipt,
  getCurrentToolCallAdmissionSource,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { getApprovedToolCallArguments } from "#veryfront/runtime/tool-call-approval-hash.ts";
import { getToolCallAdmissionReceiptSchema } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import { aliasToolResultMirrorBarrier } from "#veryfront/runtime/tool-result-mirror-barrier.ts";
import { aliasRunIdentity, bindRunIdentity } from "#veryfront/runtime/run-identity.ts";
import { PERMISSION_DENIED } from "#veryfront/errors";
import { MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES } from "../conversation/run-event-limits.ts";
import {
  createVeryfrontApiRequestUrlResolver,
  type VeryfrontApiRequestUrlResolver,
} from "#veryfront/platform/adapters/veryfront-api-url.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import {
  assertNativeRequestProcessing,
  copyNativeHeaders,
  createNativeRequestInit,
  readOwnInitField,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import {
  type ConversationRunEventQueueController,
  type ConversationRunProjection,
  type createConversationAgentRun,
  instrumentConversationRunFetch,
} from "../conversation/durable.ts";
import {
  type ConversationRunChunkMirror,
  createHostedConversationRunChunkMirror,
  type HostedConversationRunChunkMirrorOptions,
} from "../conversation/run-chunk-mirror.ts";

const DEFAULT_CHILD_RUN_EVENT_WRITER_TOKEN_TIMEOUT_MS = 10_000;
const MAX_CHILD_RUN_EVENT_WRITER_TOKEN_BYTES = 4 * 1024;
const MAX_CHILD_RUN_EVENT_WRITER_TOKEN_RESPONSE_BYTES = 16 * 1024;
const CHILD_RUN_EVENT_WRITER_TOKEN_SETUP_ERROR =
  "Unable to initialize durable child event persistence";

/** Private admission transport injected by the trusted hosted ingress. */
type InheritedRunAdmitter = (toolCallId: string, prompt: string) => (
  input: Omit<Parameters<typeof createConversationAgentRun>[0], "conversationId"> & {
    conversationId?: string;
    acceptedTaskInputReceipt?: HostedAcceptedTaskInputReceipt;
    projectChild?: ProjectChildSelection;
  },
) => Promise<ConversationRunProjection>;

type Fetch = typeof globalThis.fetch;

// These intrinsics are captured before tenant code can mutate the shared realm.
// Secret-bearing operations below must use only these references.
const responseOk = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const NativeTextEncoder = TextEncoder;
const NativeHeaders = Headers;
const headersSet = NativeHeaders.prototype.set;
const headersDelete = NativeHeaders.prototype.delete;
const NativeWeakMap = WeakMap;
const apply = Reflect.apply;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const arraySome = Array.prototype.some;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectHasOwnProperty = Object.prototype.hasOwnProperty;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSplit = String.prototype.split;
const stringToLowerCase = String.prototype.toLowerCase;
const stringTrim = String.prototype.trim;
const textEncoderEncode = NativeTextEncoder.prototype.encode;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const asyncLocalStorageGetStore = AsyncLocalStorage.prototype.getStore;
const asyncLocalStorageRun = AsyncLocalStorage.prototype.run;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGetterCandidate = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteLength",
)?.get;
const hostFetch = globalThis.fetch;
const utf8Encoder = new NativeTextEncoder();

if (typeof typedArrayByteLengthGetterCandidate !== "function") {
  throw new TypeError("Required Uint8Array byteLength intrinsic is unavailable");
}
const typedArrayByteLengthGetter = typedArrayByteLengthGetterCandidate;

function getWeakMapValue<K extends object, V>(map: WeakMap<K, V>, key: K): V | undefined {
  return apply(weakMapGet, map, [key]) as V | undefined;
}

function setWeakMapValue<K extends object, V>(map: WeakMap<K, V>, key: K, value: V): void {
  apply(weakMapSet, map, [key, value]);
}

function getAsyncStore<T>(storage: AsyncLocalStorage<T>): T | undefined {
  return apply(asyncLocalStorageGetStore, storage, []) as T | undefined;
}

function runInAsyncStore<TStore, TResult>(
  storage: AsyncLocalStorage<TStore>,
  store: TStore,
  operation: () => TResult,
): TResult {
  return apply(asyncLocalStorageRun, storage, [store, operation]) as TResult;
}

function trim(value: string): string {
  return apply(stringTrim, value, []) as string;
}

function capturedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return apply(hostFetch, globalThis, [input, init]) as Promise<Response>;
}

function snapshotFetch(fetchImpl: Fetch): Fetch {
  return (input, init) => apply(fetchImpl, undefined, [input, init]) as Promise<Response>;
}

/** Internal failure raised when the control plane cannot issue an exact-child writer token. */
export class HostedChildRunEventWriterTokenExchangeError extends Error {
  readonly classification: "aborted" | "timeout" | "failed";

  constructor(classification: "aborted" | "timeout" | "failed" = "failed") {
    super(CHILD_RUN_EVENT_WRITER_TOKEN_SETUP_ERROR);
    this.name = "HostedChildRunEventWriterTokenExchangeError";
    this.classification = classification;
  }
}

/**
 * Opaque authority for appending events to one exact hosted run.
 *
 * The credential is retained in module-private state and is not exposed as a
 * property of the capability. A capability can mint authority only for a
 * persisted direct child run.
 */
export interface HostedRunEventWriterCapability {
  /** Exchange this run's authority for an exact direct-child capability. */
  mintChildRunEventWriterCapability(
    childRunId: string,
    abortSignal?: AbortSignal,
    canonicalChildRunId?: string,
  ): Promise<HostedRunEventWriterCapability>;
}

function createParentToolStartBarrier(timeoutMs: number) {
  const committed = createPrivateMap<string, true>();
  const waiting = createPrivateMap<string, {
    promise: Promise<void>;
    resolve(): void;
    reject(error: unknown): void;
  }>();
  let failure: unknown;
  let failed = false;
  return {
    async wait(toolCallId: string): Promise<void> {
      if (failed) throw failure;
      if (committed.has(toolCallId)) return;
      const existing = waiting.get(toolCallId);
      if (existing) return await existing.promise;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((accept, refuse) => {
        resolve = accept;
        reject = refuse;
      });
      waiting.set(toolCallId, { promise, resolve, reject });
      const timer = setTimeout(
        () => reject(new Error("Parent tool start was not durably persisted")),
        timeoutMs,
      );
      try {
        await promise;
      } finally {
        clearTimeout(timer);
        waiting.delete(toolCallId);
      }
    },
    commit(toolCallId: string) {
      if (failed) return;
      committed.set(toolCallId, true);
      waiting.get(toolCallId)?.resolve();
    },
    fail(error: unknown) {
      failed = true;
      failure = error;
      waiting.forEach((entry) => entry.reject(error));
      waiting.clear();
    },
  };
}

type CapabilityState = {
  projectId?: string;
  parentToolStartBarrier?: ReturnType<typeof createParentToolStartBarrier>;
  inheritedExecution?: boolean;
  inheritedAdmitter?: InheritedRunAdmitter;
  acceptedChildEvidence?: (projectId: string, signal?: AbortSignal) => HostedAcceptedChildEvidence;
  apiUrl: string;
  resolveApiUrl: VeryfrontApiRequestUrlResolver;
  runId: string;
  canonicalRunId?: string;
  runEventAppendToken: string;
  timeoutMs: number;
  fetch: Fetch;
};

type CapabilityScope = {
  active: boolean;
  capability: HostedRunEventWriterCapability | undefined;
};

type VerifiedRequestWriterState = {
  token: string;
  projectId: string;
  runId: string;
  /** Explicit trusted-host or test transport retained with verified ingress. */
  fetch?: Fetch;
};

type VerifiedRequestWriterScope = {
  active: boolean;
  state: VerifiedRequestWriterState | undefined;
};

const capabilityState = new NativeWeakMap<HostedRunEventWriterCapability, CapabilityState>();
const admissionWriterState = new NativeWeakMap<AdmitExecutorToolCall, {
  state: CapabilityState;
  projectId: string;
}>();
const requestRunEventWriterState = new NativeWeakMap<object, VerifiedRequestWriterState>();
const capabilityStorage = new AsyncLocalStorage<CapabilityScope>();
const verifiedRequestWriterStorage = new AsyncLocalStorage<VerifiedRequestWriterScope>();

const getAdmissionMcpRequestSchema = defineSchema((v) =>
  v.object({
    jsonrpc: v.literal("2.0"),
    id: v.string().min(1),
    method: v.literal("tools/call"),
    params: v.object({
      name: v.string().min(1),
      arguments: v.record(v.string(), getJsonValueSchema()),
      _meta: v.record(v.string(), getJsonValueSchema()).optional(),
    }).strict(),
  }).strict()
);

/** Bind only an opaque exact-run host capability; no caller-provided transport is admitted. */
export function bindHostedToolCallAdmissionWriter(
  callback: AdmitExecutorToolCall,
  input: {
    capability: HostedRunEventWriterCapability;
    expectedRunId: string;
    projectId: string;
  },
): void {
  const state = getWeakMapValue(capabilityState, input.capability);
  // A host that admits tool calls has started: close the platform MCP source
  // claim here too, in case its entry point did not.
  sealPlatformRemoteMCPToolSourceFactory();
  if (
    !state || state.runId !== input.expectedRunId || !isRunUuid(state.canonicalRunId) ||
    !isRunUuid(input.projectId) || getWeakMapValue(admissionWriterState, callback)
  ) {
    throw new TypeError("Tool-call admission requires an exact hosted writer capability");
  }
  setWeakMapValue(admissionWriterState, callback, { state, projectId: input.projectId });
}

function currentHostedAdmission() {
  const source = getCurrentToolCallAdmissionSource();
  const currentReceipt = getCurrentToolCallAdmissionReceipt();
  const writer = source && getWeakMapValue(admissionWriterState, source);
  if (!writer || !currentReceipt) return undefined;
  const receipt = getToolCallAdmissionReceiptSchema().parse(currentReceipt);
  const { state, projectId } = writer;
  if (
    apply(stringToLowerCase, receipt.runId, []) !==
      apply(stringToLowerCase, state.canonicalRunId!, []) ||
    apply(stringToLowerCase, receipt.projectId, []) !== apply(stringToLowerCase, projectId, [])
  ) {
    throw new TypeError("Tool-call admission does not match its hosted writer");
  }
  const admissionMetadata = {
    tool_call_admission: {
      occurrence_id: receipt.occurrenceId,
      admission_event_id: receipt.admissionEventId,
      start_event_id: receipt.startEventId,
      tool_call_id: receipt.toolCallId,
      public_tool_call_id: receipt.publicToolCallId,
      run_id: receipt.runId,
      project_id: receipt.projectId,
    },
  };
  return { source, currentReceipt, receipt, state, projectId, admissionMetadata };
}

/** A gated REST call uses the same private writer and receipt as MCP, only at the approved tool route. */
export async function dispatchApprovedIntegrationCall(toolName: string, request: {
  requestUrl: string;
  token: string;
  serializedBody: string;
  projectSlug: string | undefined;
  signal: AbortSignal;
  onRequestDispatched: () => void;
}): Promise<Response> {
  const admission = currentHostedAdmission();
  if (!admission || !catalogApprovalPolicy(toolName)) {
    throw PERMISSION_DENIED.create({ detail: "This call requires its hosted admission" });
  }
  const { state, projectId, receipt, admissionMetadata } = admission;
  const endpoint = state.resolveApiUrl(`/integration-tools/${toolName}/run`);
  const call = privateJsonParse(request.serializedBody);
  const approved = getApprovedToolCallArguments(receipt.occurrenceId);
  if (
    request.requestUrl !== endpoint ||
    (state.projectId !== undefined &&
      apply(stringToLowerCase, state.projectId, []) !== apply(stringToLowerCase, projectId, [])) ||
    (call.run_id !== undefined && call.run_id !== state.runId) ||
    !approved || approved !== await toolCallRequestSha256(toolName, call.arguments)
  ) {
    throw PERMISSION_DENIED.create({ detail: "The call does not match the hosted approval" });
  }
  const body = privateJsonStringify({
    arguments: call.arguments,
    ...(call.agent_id !== undefined ? { agent_id: call.agent_id } : {}),
    run_id: state.runId,
    ...admissionMetadata,
    tool_call_arguments_sha256: approved,
  });
  const encoded = apply(textEncoderEncode, utf8Encoder, [body]) as Uint8Array;
  if (apply(typedArrayByteLengthGetter, encoded, []) > MAX_INTEGRATION_CALL_REQUEST_BYTES) {
    throw new RangeError("The call exceeds the integration request limit");
  }
  const headers = copyNativeHeaders(undefined);
  apply(headersSet, headers, ["Content-Type", "application/json"]);
  if (request.projectSlug) {
    apply(headersSet, headers, ["x-veryfront-project-slug", request.projectSlug]);
  }
  apply(headersSet, headers, ["Authorization", `Bearer ${request.token}`]);
  apply(headersSet, headers, ["X-Veryfront-Run-Event-Token", state.runEventAppendToken]);
  const init = createNativeRequestInit(undefined, {
    method: "POST",
    headers,
    body,
    signal: request.signal,
    redirect: "error",
  });
  const assertCurrent = () => {
    request.signal.throwIfAborted();
    if (
      getCurrentToolCallAdmissionSource() !== admission.source ||
      getCurrentToolCallAdmissionReceipt() !== admission.currentReceipt
    ) {
      throw new TypeError("Tool-call admission dispatch scope is no longer current");
    }
  };
  assertCurrent();
  // Only the guarded transport knows when DNS and the other pre-send checks have passed.
  const send = createVeryfrontApiOriginBoundOutboundFetch(
    endpoint,
    request.onRequestDispatched,
    assertCurrent,
  );
  assertNativeRequestProcessing();
  const response = await send(endpoint, init);
  const status = apply(responseStatus, response, []);
  if (status >= 300 && status < 400) {
    const stream = apply(responseBody, response, []) as ReadableStream | null;
    if (stream) await cancelPrivateStream(stream).catch(() => undefined);
    throw PERMISSION_DENIED.create({ detail: "An approved call cannot follow a redirect" });
  }
  return response;
}

/**
 * Dispatch proof only to the exact owning MCP endpoint with captured host transport.
 * Neither credentials nor credential-bearing headers leave this module.
 */
export function getHostedToolCallAdmissionRequestFetch(endpoint: string): Fetch | undefined {
  const admission = currentHostedAdmission();
  if (!admission) return undefined;
  const { source, currentReceipt, receipt, state, projectId, admissionMetadata } = admission;
  let resolvedEndpoint: string;
  try {
    resolvedEndpoint = state.resolveApiUrl(endpoint);
  } catch {
    return undefined;
  }
  if (
    resolvedEndpoint !== state.resolveApiUrl("/mcp") &&
    resolvedEndpoint !== state.resolveApiUrl(`/projects/${projectId}/mcp`)
  ) {
    throw PERMISSION_DENIED.create({
      detail: "Target tool-call admission requires the exact owning MCP endpoint",
    });
  }

  return async (target, init) => {
    const method = readOwnInitField(init, "method");
    const requestBody = readOwnInitField(init, "body");
    if (
      target !== resolvedEndpoint || method !== "POST" || typeof requestBody !== "string" ||
      getCurrentToolCallAdmissionSource() !== source ||
      getCurrentToolCallAdmissionReceipt() !== currentReceipt
    ) {
      throw new TypeError("Tool-call admission dispatch scope is no longer current");
    }
    const signal = readOwnInitField(init, "signal");
    signal?.throwIfAborted();
    const request = getAdmissionMcpRequestSchema().parse(
      apply(jsonParse, undefined, [requestBody]),
    );
    const approvedArguments = getApprovedToolCallArguments(receipt.occurrenceId);
    const body = apply(jsonStringify, undefined, [{
      ...request,
      params: {
        ...request.params,
        _meta: {
          ...request.params._meta,
          run_id: state.runId,
          ...admissionMetadata,
          // The approved request of a gated call, which the platform matches against the call's approval. Always
          // set here, so a value the caller put in `_meta` never reaches the platform (undefined is dropped).
          tool_call_arguments_sha256: approvedArguments,
        },
      },
    }]);
    const headers = copyNativeHeaders(readOwnInitField(init, "headers"));
    apply(headersDelete, headers, ["X-Veryfront-Run-Event-Writer-Token"]);
    apply(headersSet, headers, ["X-Veryfront-Run-Event-Writer-Token", state.runEventAppendToken]);
    const requestInit = createNativeRequestInit(undefined, {
      method: "POST",
      headers,
      body,
      signal,
      redirect: "error",
    });
    assertNativeRequestProcessing();
    return await state.fetch(resolvedEndpoint, requestInit);
  };
}

function isNoStoreResponse(response: Response): boolean {
  const value = response.headers.get("Cache-Control");
  if (value === null) return false;
  const directives = apply(stringSplit, value, [","]) as string[];
  return apply(arraySome, directives, [
    (directive: string) => apply(stringToLowerCase, trim(directive), []) === "no-store",
  ]) as boolean;
}

function isValidRunEventWriterToken(
  token: unknown,
  maxBytes = MAX_CHILD_RUN_EVENT_WRITER_TOKEN_BYTES,
): token is string {
  if (typeof token !== "string" || token.length === 0 || trim(token) !== token) {
    return false;
  }
  const encoded = apply(textEncoderEncode, utf8Encoder, [token]) as Uint8Array;
  const byteLength = apply(typedArrayByteLengthGetter, encoded, []) as number;
  return byteLength <= maxBytes;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function";
}

function isRunUuid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  for (let index = 0; index < 36; index++) {
    const code = apply(stringCharCodeAt, value, [index]) as number;
    const hyphen = index === 8 || index === 13 || index === 18 || index === 23;
    const hex = (code >= 48 && code <= 57) || (code >= 97 && code <= 102) ||
      (code >= 65 && code <= 70);
    if (hyphen ? code !== 45 : !hex) return false;
  }
  return true;
}

function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return apply(objectHasOwnProperty, value, [key])
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function parseRunEventToken(value: unknown, canonicalChildRunId: string): string {
  if (typeof value !== "object" || value === null || arrayIsArray(value)) {
    throw new HostedChildRunEventWriterTokenExchangeError();
  }
  const token = ownValue(value, "token");
  const permissions = ownValue(value, "permissions");
  if (
    !isValidRunEventWriterToken(token) ||
    ownValue(value, "token_type") !== "Bearer" ||
    ownValue(value, "run_id") !== canonicalChildRunId ||
    typeof ownValue(value, "expires_at") !== "string" ||
    !arrayIsArray(permissions) || permissions.length !== 1 ||
    permissions[0] !== "run.events.append"
  ) {
    throw new HostedChildRunEventWriterTokenExchangeError();
  }
  return token;
}

async function exchangeChildRunEventWriterToken(
  state: CapabilityState,
  canonicalChildRunId: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  let cancellation: "aborted" | "timeout" | undefined;
  const cancel = (classification: "aborted" | "timeout") => {
    if (controller.signal.aborted) return;
    cancellation = classification;
    controller.abort();
  };
  const onAbort = () => cancel("aborted");
  if (abortSignal?.aborted) {
    cancel("aborted");
  } else {
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutId = setTimeout(() => cancel("timeout"), state.timeoutMs);
  const url = state.resolveApiUrl(
    `/runs/${encodeURIComponent(canonicalChildRunId)}/event-tokens`,
  );

  try {
    const response = await state.fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${state.runEventAppendToken}`,
        "Cache-Control": "no-store",
      },
      cache: "no-store",
      signal: controller.signal,
    });
    if (cancellation) {
      throw new HostedChildRunEventWriterTokenExchangeError(cancellation);
    }

    if (!response.ok || !isNoStoreResponse(response)) {
      throw new HostedChildRunEventWriterTokenExchangeError();
    }

    const responseBody = await readResponseTextPrefix(
      response,
      MAX_CHILD_RUN_EVENT_WRITER_TOKEN_RESPONSE_BYTES,
      controller.signal,
    );
    if (responseBody.truncated) {
      throw new HostedChildRunEventWriterTokenExchangeError();
    }
    let responseValue: unknown;
    try {
      responseValue = apply(jsonParse, undefined, [responseBody.text]);
    } catch {
      throw new HostedChildRunEventWriterTokenExchangeError();
    }
    const token = parseRunEventToken(responseValue, canonicalChildRunId);
    if (cancellation) {
      throw new HostedChildRunEventWriterTokenExchangeError(cancellation);
    }
    return token;
  } catch (error) {
    if (error instanceof HostedChildRunEventWriterTokenExchangeError) throw error;
    throw new HostedChildRunEventWriterTokenExchangeError(cancellation ?? "failed");
  } finally {
    clearTimeout(timeoutId);
    abortSignal?.removeEventListener("abort", onAbort);
  }
}

/** Retain verified ingress authority without adding it to the parsed request contract. */
export function registerHostedRunEventWriterToken(
  request: object,
  input: VerifiedRequestWriterState,
): void {
  setWeakMapValue(requestRunEventWriterState, request, input);
}

/** Create the opaque exact-run capability associated with a verified parsed request. */
export function createHostedRunEventWriterCapabilityForRequest(
  request: object,
  input: Omit<Parameters<typeof createHostedRunEventWriterCapability>[0], "runEventAppendToken">,
): HostedRunEventWriterCapability | undefined {
  const directState = getWeakMapValue(requestRunEventWriterState, request);
  const ambientScope = getAsyncStore(verifiedRequestWriterStorage);
  const ambientState = ambientScope?.active ? ambientScope.state : undefined;
  const candidateState = directState ?? ambientState;
  const requestRecord = request as Record<string, unknown>;
  const durableRootRun = requestRecord.durableRootRun;
  const matchesAmbientRequest = directState !== undefined ||
    (candidateState !== undefined &&
      requestRecord.projectId === candidateState.projectId &&
      typeof durableRootRun === "object" && durableRootRun !== null &&
      (durableRootRun as Record<string, unknown>).runId === candidateState.runId);
  const token = matchesAmbientRequest && candidateState?.runId === input.runId
    ? candidateState.token
    : undefined;
  return token
    ? createHostedRunEventWriterCapability({
      ...input,
      projectId: candidateState?.projectId,
      runEventAppendToken: token,
      fetch: input.fetch ?? candidateState?.fetch,
    })
    : undefined;
}

/** Allow identity-preserving request clones to reuse a verified writer during preparation. */
export async function runWithVerifiedHostedRunEventWriterRequest<T>(
  request: object,
  operation: () => T | Promise<T>,
): Promise<T> {
  const scope: VerifiedRequestWriterScope = {
    active: true,
    state: getWeakMapValue(requestRunEventWriterState, request),
  };
  try {
    return await runInAsyncStore(verifiedRequestWriterStorage, scope, operation);
  } finally {
    scope.active = false;
    scope.state = undefined;
  }
}

/**
 * Create an exact-run event-writer capability from a credential verified by
 * trusted ingress. General user API tokens are not run-event credentials.
 * The returned frozen object does not expose or serialize the credential.
 */
export function createHostedRunEventWriterCapability(input: {
  /** Host-verified project owning this run and its accepted-input evidence. */
  projectId?: string;
  /** Whether this generation executes an attached local callback. */
  inheritedExecution?: boolean;
  /** Trusted Veryfront API base URL used for child-capability exchange. */
  apiUrl: string;
  /** Exact run authorized by `runEventAppendToken`. */
  runId: string;
  /** Canonical routing UUID supplied by trusted dispatch. */
  canonicalRunId?: string;
  inheritedAdmitter?: InheritedRunAdmitter;
  acceptedChildEvidence?: (projectId: string, signal?: AbortSignal) => HostedAcceptedChildEvidence;
  /** Exact-run append credential obtained from trusted ingress. */
  runEventAppendToken: string;
  /** Bounded child-capability exchange timeout. */
  timeoutMs?: number;
  /** Explicit trusted-host or test transport; tenant code must omit this seam. */
  fetch?: Fetch;
}): HostedRunEventWriterCapability {
  if (
    !isValidRunEventWriterToken(input.runEventAppendToken, MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES)
  ) {
    throw new HostedChildRunEventWriterTokenExchangeError();
  }
  const state: CapabilityState = {
    projectId: input.projectId,
    inheritedExecution: input.inheritedExecution,
    apiUrl: input.apiUrl,
    resolveApiUrl: createVeryfrontApiRequestUrlResolver(input.apiUrl),
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    inheritedAdmitter: input.inheritedAdmitter,
    acceptedChildEvidence: input.acceptedChildEvidence,
    runEventAppendToken: input.runEventAppendToken,
    timeoutMs: input.timeoutMs ?? DEFAULT_CHILD_RUN_EVENT_WRITER_TOKEN_TIMEOUT_MS,
    fetch: input.fetch ? snapshotFetch(input.fetch) : capturedFetch,
  };
  const capability = objectCreate(null) as HostedRunEventWriterCapability;
  objectDefineProperty(capability, "mintChildRunEventWriterCapability", {
    enumerable: false,
    value: async (childRunId: string, abortSignal?: AbortSignal, canonicalChildRunId?: string) => {
      const canonical = canonicalChildRunId ?? childRunId;
      if (!isRunUuid(canonical)) {
        throw new HostedChildRunEventWriterTokenExchangeError();
      }
      const childToken = await exchangeChildRunEventWriterToken(state, canonical, abortSignal);
      return createHostedRunEventWriterCapability({
        apiUrl: state.apiUrl,
        runId: childRunId,
        canonicalRunId: canonical,
        runEventAppendToken: childToken,
        timeoutMs: state.timeoutMs,
        fetch: state.fetch,
      });
    },
  });
  setWeakMapValue(capabilityState, capability, state);
  return objectFreeze(capability);
}

/** @internal Rotate a trusted worker's exact-run writer after lease renewal. */
export function refreshHostedRunEventWriterCapability(
  capability: HostedRunEventWriterCapability,
  input: { runId: string; runEventAppendToken: string },
): void {
  const state = getWeakMapValue(capabilityState, capability);
  if (
    !state || state.runId !== input.runId ||
    !isValidRunEventWriterToken(input.runEventAppendToken, MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES)
  ) {
    throw new HostedChildRunEventWriterTokenExchangeError();
  }
  state.runEventAppendToken = input.runEventAppendToken;
}

/** Build a durable mirror from private capability state without exposing its credential. */
export function createHostedConversationRunChunkMirrorFromCapability(
  capability: HostedRunEventWriterCapability | undefined,
  input:
    & Omit<HostedConversationRunChunkMirrorOptions, "apiUrl" | "authToken" | "runId" | "fetch">
    & {
      /** Exact durable run for which the caller is preparing a mirror. */
      expectedRunId: string;
    },
): ConversationRunChunkMirror | undefined {
  if (!capability) return undefined;
  const state = getWeakMapValue(capabilityState, capability);
  if (!state || state.runId !== input.expectedRunId) return undefined;
  const { expectedRunId: _expectedRunId, ...mirrorInput } = input;
  const barrier = state.inheritedAdmitter
    ? state.parentToolStartBarrier ??= createParentToolStartBarrier(state.timeoutMs)
    : undefined;
  const pendingStarts = createPrivateMap<string, true>();
  const mirror = createHostedConversationRunChunkMirror({
    ...mirrorInput,
    apiUrl: state.apiUrl,
    authToken: state.runEventAppendToken,
    getAuthToken: () => state.runEventAppendToken,
    runId: state.runId,
    canonicalRunId: state.canonicalRunId,
    // Capability transports are host-owned, but durable persistence still
    // needs to stay in the active execution trace.
    fetch: instrumentConversationRunFetch(state.fetch),
    ...(barrier
      ? {
        runQueueFlush: async <T>(operation: () => Promise<T>): Promise<T> => {
          const result = await (input.runQueueFlush ? input.runQueueFlush(operation) : operation());
          // This scheduler callback receives the queue controller's validated flush result.
          const flushed = result as Awaited<
            ReturnType<ConversationRunEventQueueController["flush"]>
          >;
          if (flushed.outcome === "stopped") {
            barrier.fail(new Error("Parent event persistence is closed"));
          } else if (flushed.outcome === "flushed" && flushed.pendingEventCount === 0) {
            pendingStarts.forEach((_value, toolCallId) => barrier.commit(toolCallId));
            pendingStarts.clear();
          }
          return result;
        },
      }
      : {}),
  });
  // The run's canonical id comes from the same exact-run authority as the mirror.
  if (isRunUuid(state.canonicalRunId)) bindRunIdentity(mirror, state.canonicalRunId);
  if (!barrier) return mirror;
  const confirm = async (toolCallId: string) => {
    try {
      const snapshot = await mirror.flush();
      if (snapshot.disabled) throw new Error("Parent event persistence is closed");
      if (snapshot.pendingEventCount === 0 && !snapshot.inFlight) {
        barrier.commit(toolCallId);
        pendingStarts.delete(toolCallId);
      }
    } catch (error) {
      if (mirror.getSnapshot().disabled) barrier.fail(error);
      throw error;
    }
  };
  const wrapper: ConversationRunChunkMirror = {
    ...mirror,
    async handleChunk(chunk) {
      await mirror.handleChunk(chunk);
      if (chunk.type === "tool-input-start") {
        pendingStarts.set(chunk.toolCallId, true);
        await confirm(chunk.toolCallId);
      }
    },
    async appendEvents(events, options) {
      await mirror.appendEvents(events, options);
      for (const event of events) {
        if (event.type === "TOOL_CALL_START" && typeof event.toolCallId === "string") {
          pendingStarts.set(event.toolCallId, true);
          await confirm(event.toolCallId);
        }
      }
    },
    dispose() {
      barrier.fail(new Error("Parent event persistence is closed"));
      mirror.dispose();
    },
  };
  if (mirrorInput.runtimeObservations) aliasToolResultMirrorBarrier(mirror, wrapper);
  aliasRunIdentity(mirror, wrapper);
  return wrapper;
}

/** Return a routing identifier only for the exact run bound to this capability. */
export function hostedRunCanonicalId(
  capability: HostedRunEventWriterCapability | undefined,
  expectedRunId: string,
): string | undefined {
  if (!capability) return undefined;
  const state = getWeakMapValue(capabilityState, capability);
  return state?.runId === expectedRunId ? state.canonicalRunId : undefined;
}

/** Return the capability installed only while internal tool closures are assembled. */
export function getActiveHostedRunEventWriterCapability():
  | HostedRunEventWriterCapability
  | undefined {
  const scope = getAsyncStore(capabilityStorage);
  return scope?.active ? scope.capability : undefined;
}

/** Run a bounded internal scope with privately bound exact-run authority. */
export function runWithHostedRunEventWriterCapability<T>(
  capability: HostedRunEventWriterCapability | undefined,
  operation: () => T,
): T {
  const scope: CapabilityScope = { active: true, capability };
  const revoke = () => {
    scope.active = false;
    scope.capability = undefined;
  };
  try {
    const result = runInAsyncStore(capabilityStorage, scope, operation);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).finally(revoke) as T;
    }
    revoke();
    return result;
  } catch (error) {
    revoke();
    throw error;
  }
}

/** Wait on the private exact-parent persistence barrier before a child transport runs. */
export async function waitForHostedParentToolStart(
  capability: HostedRunEventWriterCapability | undefined,
  parentRunId: string,
  toolCallId: string,
): Promise<void> {
  const state = capability ? getWeakMapValue(capabilityState, capability) : undefined;
  if (!state || state.runId !== parentRunId) {
    throw new Error("Parent tool start persistence authority is required");
  }
  const barrier = state.parentToolStartBarrier ??= createParentToolStartBarrier(state.timeoutMs);
  await barrier.wait(toolCallId);
}

/** Obtain a parent-bound admission closure without disclosing its credential. */
export function inheritedChildAdmitter(
  capability: HostedRunEventWriterCapability | undefined,
  parentRunId: string,
  toolCallId: string,
  prompt: string,
) {
  const state = capability ? getWeakMapValue(capabilityState, capability) : undefined;
  if (!state || state.runId !== parentRunId || !state.inheritedAdmitter) {
    throw new Error("Inherited child admission authority is required");
  }
  const admit = state.inheritedAdmitter(toolCallId, prompt);
  return async (input: Parameters<typeof admit>[0]) => {
    await state.parentToolStartBarrier?.wait(toolCallId);
    return await admit(input);
  };
}

/** Check the private execution mode of the exact run preparing its tools. */
export function hostedRunIsInherited(
  capability: HostedRunEventWriterCapability | undefined,
  runId: string,
): boolean {
  const state = capability ? getWeakMapValue(capabilityState, capability) : undefined;
  return state?.runId === runId && state.inheritedExecution === true;
}

/** Opaque receipt returned only after the exact-parent runtime event is durable. */
export type HostedAcceptedTaskInputReceipt = { readonly __acceptedTaskInputReceipt: never };
const acceptedTaskInputReceipts = new NativeWeakMap<
  object,
  { parentRunId: string; canonicalParentRunId: string; eventId: number; targetAgentId: string }
>();
export async function persistHostedAcceptedTaskInput(
  input: {
    capability?: HostedRunEventWriterCapability;
    parentRunId: string;
    event: HostedAcceptedTaskInputEvent;
    toolCallId: string;
    abortSignal?: AbortSignal;
  },
): Promise<HostedAcceptedTaskInputReceipt> {
  const capability = input.capability ?? getActiveHostedRunEventWriterCapability();
  const state = capability && getWeakMapValue(capabilityState, capability);
  if (
    !state || state.runId !== input.parentRunId || !state.canonicalRunId ||
    !isRunUuid(state.canonicalRunId)
  ) throw new Error("Accepted task input requires exact-parent hosted authority");
  if (typeof input.toolCallId !== "string" || !trim(input.toolCallId)) {
    throw new Error("Accepted task input requires a tool call identity");
  }
  const event = snapshotHostedAcceptedTaskInputEvent(input.event);
  const idempotencyKey = hash(
    "sha256",
    privateJsonStringify([state.canonicalRunId, input.toolCallId, event.type]),
  );
  const signal = input.abortSignal
    ? AbortSignal.any([input.abortSignal, AbortSignal.timeout(state.timeoutMs)])
    : AbortSignal.timeout(state.timeoutMs);
  const response = await state.fetch(
    state.resolveApiUrl(`/runs/${encodeURIComponent(state.canonicalRunId)}/events`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.runEventAppendToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: privateJsonStringify({ events: [event] }),
      redirect: "error",
      signal,
    },
  );
  if (!apply(responseOk, response, [])) {
    throw new Error(
      `Accepted task input persistence failed (${apply(responseStatus, response, [])})`,
    );
  }
  const stream = apply(responseBody, response, []) as ReadableStream<Uint8Array> | null;
  const responseText = await readResponseTextPrefix(
    { body: stream ? { getReader: () => getPrivateStreamReader(stream) } : null },
    4096,
    signal,
  );
  if (responseText.truncated) throw new Error("Accepted input persistence receipt exceeds budget");
  const body = privateJsonParse(responseText.text);
  const eventId = ownValue(body, "latest_event_id");
  if (
    ownValue(body, "run_id") !== state.canonicalRunId || ownValue(body, "appended_count") !== 1 ||
    typeof eventId !== "number" || !numberIsSafeInteger(eventId) || eventId <= 0
  ) throw new Error("Invalid accepted task input persistence receipt");
  const receipt = objectCreate(null) as HostedAcceptedTaskInputReceipt;
  setWeakMapValue(acceptedTaskInputReceipts, receipt, {
    parentRunId: state.runId,
    canonicalParentRunId: state.canonicalRunId,
    eventId,
    targetAgentId: event.targetAgentId,
  });
  return objectFreeze(receipt);
}
export function hostedAcceptedTaskInputReference(
  receipt: HostedAcceptedTaskInputReceipt | undefined,
  parentRunId: string,
  targetAgentId: string,
): { event_id: number } | undefined {
  if (receipt === undefined) return undefined;
  const state = getWeakMapValue(acceptedTaskInputReceipts, receipt);
  if (!state || state.parentRunId !== parentRunId || state.targetAgentId !== targetAgentId) {
    throw new Error("Unverified accepted task input receipt");
  }
  return objectFreeze({ event_id: state.eventId });
}

/** Only a same-project exact-parent capability can resolve accepted input. */
export function hostedRunCanResolveAcceptedChildInput(
  capability: HostedRunEventWriterCapability | undefined,
  parentRunId: string,
  projectId: string,
): boolean {
  const state = capability && getWeakMapValue(capabilityState, capability);
  return !!state?.acceptedChildEvidence && state.runId === parentRunId &&
    state.projectId === projectId && !!state.canonicalRunId;
}

export function hostedAcceptedChildEvidenceFromCapability(
  capability: HostedRunEventWriterCapability | undefined,
  parentRunId: string,
  projectId: string,
  signal?: AbortSignal,
): HostedAcceptedChildEvidence {
  const state = capability && getWeakMapValue(capabilityState, capability);
  if (!state || state.runId !== parentRunId || !state.acceptedChildEvidence) {
    throw new Error("Accepted child readers require parent writer authority");
  }
  return state.acceptedChildEvidence(projectId, signal);
}
