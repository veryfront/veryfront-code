import { selectRunEventAppendEndpoint } from "#veryfront/runtime/embedding-model-call-context.ts";
import { getRecoveryOwnershipReceiptSchema } from "#veryfront/internal-agents/recovery-admission-schema.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { readModelCallCaptureWireReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import type { Embedding } from "#veryfront/embedding/index.ts";
import { createEmbeddingFacade } from "#veryfront/embedding/embedding.ts";
import { createVeryfrontCloudInferenceEmbeddingModel } from "#veryfront/embedding/veryfront-cloud/provider.ts";
import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

const PROBE_ENABLED = "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_STAGE";
const PROBE_ID = "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_ID";
const PROBE_PROJECT_ID = "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_PROJECT_ID";
const PROBE_WORKER_ID = "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_WORKER_ID";
const PROBE_CHILD_TOOL_CALL_ID =
  "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_CHILD_TOOL_CALL_ID";
const PROBE_EXPIRES_AT = "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_EXPIRES_AT";
const PROBE_OPERATION_TIMEOUT_MS =
  "VERYFRONT_AGENT_WORKER_RUNTIME_OWNERSHIP_PROBE_OPERATION_TIMEOUT_MS";
const DEFAULT_OPERATION_TIMEOUT_MS = 5_000;
const MAX_OPERATION_TIMEOUT_MS = 30_000;
const MAX_ACTIVATION_WINDOW_MS = 6 * 60 * 60 * 1_000;
const PROBE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RuntimeAbortSignalTimeout = AbortSignal.timeout;
const RuntimeError = Error;
const RuntimeArrayIsArray = Array.isArray;
const RuntimeArrayPrototypeFind = Array.prototype.find;
const RuntimeArrayPrototypeAt = Array.prototype.at;
const RuntimeArrayPrototypeSome = Array.prototype.some;
const RuntimeArrayPrototypeSort = Array.prototype.sort;
const RuntimeAtob = atob;
const RuntimeJSONParse = JSON.parse;
const RuntimeJSONstringify = JSON.stringify;
const RuntimeNumberIsFinite = Number.isFinite;
const RuntimeNumberIsSafeInteger = Number.isSafeInteger;
const RuntimeObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const RuntimeObjectKeys = Object.keys;
const RuntimeMathFround = Math.fround;
const RuntimeStringPrototypeCharCodeAt = String.prototype.charCodeAt;
const RuntimeStringPrototypeSlice = String.prototype.slice;
const RuntimeStringPrototypeStartsWith = String.prototype.startsWith;
const RuntimeStringPrototypeToLowerCase = String.prototype.toLowerCase;
const RuntimeStringPrototypeReplaceAll = String.prototype.replaceAll;
const RuntimeStringPrototypeIncludes = String.prototype.includes;
const RuntimeStringPrototypeSplit = String.prototype.split;
const RuntimeReflectApply = Reflect.apply;
const RuntimeMapPrototypeClear = Map.prototype.clear;
const RuntimeMapPrototypeDelete = Map.prototype.delete;
const RuntimeMapPrototypeGet = Map.prototype.get;
const RuntimeMapPrototypeSet = Map.prototype.set;
const RuntimeEncodeURIComponent = encodeURIComponent;
const RuntimeURL = URL;
const RuntimeURLPrototypeOriginGet = Object.getOwnPropertyDescriptor(URL.prototype, "origin")!.get!;
const RuntimeURLPrototypeHrefGet = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.get!;
const RuntimeResponseStatusGet = Object.getOwnPropertyDescriptor(Response.prototype, "status")!
  .get!;
const RuntimeResponseOkGet = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const RuntimeResponseText = Response.prototype.text;
const CANONICAL_KNOWLEDGE_BRANCH = "main";
const CANONICAL_KNOWLEDGE_MODEL = {
  name: "gemini-embedding-001",
  provider: "google",
  dimension: 3072,
} as const;

export interface AgentWorkerRuntimeOwnershipProbeCredentials {
  authToken: string;
  inferenceToken?: string;
  assertInferenceCredentialActive?: () => void;
  runEventToken: string;
  runTerminalToken: string;
}

export interface AgentWorkerRuntimeOwnershipProbeRun {
  runId: string;
  canonicalRunId: string;
  projectId: string | null;
  agentId: string;
  latestExternalEventSequence: number;
  leaseExpiresAtMs?: number | null;
}

export type AgentWorkerRuntimeOwnershipProbePhase =
  | "canonical-source-index"
  | "replaced-generation-denial"
  | "expired-lease-denial"
  | "cancelled-child-denial";

export type AgentWorkerRuntimeOwnershipProbeReceiptStatus = "ok" | "skipped" | "error";

export interface AgentWorkerRuntimeOwnershipProbeReceipt {
  probe: "agent-worker-runtime-ownership";
  probeId: string;
  phase: AgentWorkerRuntimeOwnershipProbePhase;
  status: AgentWorkerRuntimeOwnershipProbeReceiptStatus;
  workerId: string;
  runId: string;
  canonicalRunId: string;
  projectId?: string;
  beforeHash?: string;
  afterHash?: string;
  sourcePath?: string;
  sourceHash?: string;
  sourceVersionHash?: string;
  indexRequestHash?: string;
  indexResponseHash?: string;
  eventBeforeHash?: string;
  eventAfterHash?: string;
  eventResponseHash?: string;
  childCreateResponseHash?: string;
  deniedStatus?: number;
  reason?: string;
  errorType?: string;
}

export interface AgentWorkerRuntimeOwnershipProbeActivation {
  probeId: string;
  projectId: string;
  workerId?: string;
  childToolCallId?: string;
  expiresAtMs: number;
  operationTimeoutMs: number;
}

export type AgentWorkerRuntimeOwnershipProbeReceiptSink = (
  receipt: AgentWorkerRuntimeOwnershipProbeReceipt,
) => void;
export type AgentWorkerRuntimeOwnershipProbeEnvReader = (key: string) => string | undefined;

export interface AgentWorkerRuntimeOwnershipProbeClaimInput {
  apiUrl: string;
  fetch: typeof fetch;
  workerId: string;
  run: AgentWorkerRuntimeOwnershipProbeRun;
  credentials: AgentWorkerRuntimeOwnershipProbeCredentials;
  embedder?: Embedding;
}

export interface AgentWorkerRuntimeOwnershipProbeRenewInput
  extends AgentWorkerRuntimeOwnershipProbeClaimInput {
  previousCredentials?: AgentWorkerRuntimeOwnershipProbeCredentials;
}

export interface AgentWorkerRuntimeOwnershipProbeLeaseLostInput
  extends AgentWorkerRuntimeOwnershipProbeClaimInput {
  currentCredentials?: AgentWorkerRuntimeOwnershipProbeCredentials;
}

export interface AgentWorkerRuntimeOwnershipProbeCancelledInput
  extends AgentWorkerRuntimeOwnershipProbeClaimInput {}

export interface AgentWorkerRuntimeOwnershipProbeResult {
  latestExternalEventSequence?: number;
}

interface RetainedCanonicalSourceIndexProof {
  sourcePath: string;
  sourceHash: string;
  sourceVersionHash: string;
  sourceFileId: string;
  sourceVersionId: string;
  indexRequestHash: string;
  indexResponseHash: string;
  content: string;
  sourceWire: string;
  indexWire: string;
  readAuthToken: string;
  indexStateHash: string;
  beforeHash: string;
}

export interface AgentWorkerRuntimeOwnershipProbe {
  afterClaim(
    input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  ): Promise<AgentWorkerRuntimeOwnershipProbeResult | void>;
  afterRenew(
    input: AgentWorkerRuntimeOwnershipProbeRenewInput,
  ): Promise<AgentWorkerRuntimeOwnershipProbeResult | void>;
  afterLeaseLost(input: AgentWorkerRuntimeOwnershipProbeLeaseLostInput): Promise<void>;
  afterCancelled(input: AgentWorkerRuntimeOwnershipProbeCancelledInput): Promise<void>;
  afterTerminal?(input: AgentWorkerRuntimeOwnershipProbeClaimInput): Promise<void>;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!RuntimeNumberIsSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function parseExpiry(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const numeric = Number(value);
  if (RuntimeNumberIsFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(value);
  return RuntimeNumberIsFinite(parsed) ? parsed : undefined;
}

function isEmptyActivationField(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value.trim() === "";
}

function readActivationFromEnv(
  readEnv: AgentWorkerRuntimeOwnershipProbeEnvReader,
  nowMs: number,
): AgentWorkerRuntimeOwnershipProbeActivation | undefined {
  if (readEnv(PROBE_ENABLED) !== "1") return undefined;

  const probeId = readEnv(PROBE_ID) ?? "agent-worker-stage-probe";
  const projectId = readEnv(PROBE_PROJECT_ID);
  const workerId = readEnv(PROBE_WORKER_ID);
  const childToolCallId = readEnv(PROBE_CHILD_TOOL_CALL_ID);
  const expiresAtMs = parseExpiry(readEnv(PROBE_EXPIRES_AT));
  const timeoutMs = parsePositiveInteger(readEnv(PROBE_OPERATION_TIMEOUT_MS)) ??
    DEFAULT_OPERATION_TIMEOUT_MS;

  if (!PROBE_ID_RE.test(probeId)) return undefined;
  if (projectId === undefined || projectId.trim() === "") return undefined;
  if (isEmptyActivationField(workerId)) return undefined;
  if (isEmptyActivationField(childToolCallId)) return undefined;
  if (expiresAtMs === undefined || expiresAtMs <= nowMs) return undefined;
  if (expiresAtMs - nowMs > MAX_ACTIVATION_WINDOW_MS) return undefined;

  return {
    probeId,
    projectId,
    workerId,
    childToolCallId,
    expiresAtMs,
    operationTimeoutMs: Math.min(timeoutMs, MAX_OPERATION_TIMEOUT_MS),
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return RuntimeJSONstringify(value);
  if (RuntimeArrayIsArray(value)) {
    let output = "[";
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) output += ",";
      output += stableJson(value[index]);
    }
    return output + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = RuntimeReflectApply(
    RuntimeArrayPrototypeSort,
    RuntimeObjectKeys(record),
    [],
  ) as string[];
  let output = "{";
  for (let index = 0; index < keys.length; index += 1) {
    if (index > 0) output += ",";
    const key = keys[index]!;
    output += `${RuntimeJSONstringify(key)}:${stableJson(record[key])}`;
  }
  return output + "}";
}

async function safeHash(value: unknown): Promise<string> {
  return await computeHash(stableJson(value));
}

function classifyError(error: unknown): string {
  if (error instanceof DOMException) return "DOMException";
  if (error instanceof Error) return "Error";
  return typeof error;
}

async function readResponseBody(response: Response): Promise<unknown> {
  let text = "";
  try {
    text = await RuntimeReflectApply(RuntimeResponseText, response, []) as string;
  } catch {
    return null;
  }
  if (text === "") return null;
  try {
    return RuntimeJSONParse(text) as unknown;
  } catch {
    return { text };
  }
}

function readJwtPayload(token: string): Record<string, unknown> | undefined {
  const part = (RuntimeReflectApply(RuntimeStringPrototypeSplit, token, ["."]) as string[])[1];
  if (!part) return undefined;
  try {
    const base64 = RuntimeReflectApply(RuntimeStringPrototypeReplaceAll, part, [
      "-",
      "+",
    ]) as string;
    const normalized = RuntimeReflectApply(RuntimeStringPrototypeReplaceAll, base64, [
      "_",
      "/",
    ]) as string;
    const payload = RuntimeJSONParse(RuntimeAtob(normalized)) as unknown;
    return payload !== null && typeof payload === "object" && !RuntimeArrayIsArray(payload)
      ? payload as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An own data property of an API response object. Parsed JSON inherits Object.prototype,
 * which worker code can extend, so an inherited or accessor value is never evidence.
 */
function ownValue(body: unknown, field: string): unknown {
  if (body === null || typeof body !== "object") return undefined;
  const descriptor = RuntimeReflectApply(RuntimeObjectGetOwnPropertyDescriptor, Object, [
    body,
    field,
  ]) as PropertyDescriptor | undefined;
  return descriptor?.value;
}

function readProblemStringField(body: unknown, field: "slug" | "type" | "code" | "detail") {
  const value = ownValue(body, field);
  return typeof value === "string" ? value : undefined;
}

function readProblemSlug(body: unknown): string | undefined {
  const slug = readProblemStringField(body, "slug");
  if (slug !== undefined) {
    return RuntimeReflectApply(RuntimeStringPrototypeToLowerCase, slug, []) as string;
  }
  const type = readProblemStringField(body, "type");
  if (type === undefined) return undefined;
  const normalizedType = RuntimeReflectApply(RuntimeStringPrototypeToLowerCase, type, []) as string;
  const parts = RuntimeReflectApply(RuntimeStringPrototypeSplit, normalizedType, ["/"]) as string[];
  return RuntimeReflectApply(RuntimeArrayPrototypeAt, parts, [-1]) as string | undefined;
}

type ReplayAuthorityOperation = "source" | "index" | "event";

function isCanonicalSourceAuthorityProblem(
  status: number,
  slug: string | undefined,
  detail: string | undefined,
): boolean {
  return status === 403 && slug === "authorization-denied" &&
    detail === "Run no longer permits canonical source writes";
}

function isCanonicalIndexAuthorityProblem(
  status: number,
  slug: string | undefined,
  detail: string | undefined,
): boolean {
  return status === 403 && slug === "authorization-denied" &&
    detail === "Run no longer permits canonical indexing";
}

function isCurrentWorkerEventAuthorityProblem(
  status: number,
  slug: string | undefined,
  detail: string | undefined,
): boolean {
  if (slug !== "state-conflict" || status !== 409) return false;
  return detail === "This execution generation is no longer current; stop execution" ||
    detail === "Streamed run appends require the current signed executor generation" ||
    detail === "Delegated run appends require the current root execution generation" ||
    detail === "Detached run appends require the current signed lease generation";
}

function isReplayAuthorityDenied(
  response: { status: number; body: unknown },
  operation: ReplayAuthorityOperation,
): boolean {
  const slug = readProblemSlug(response.body);
  const detail = readProblemStringField(response.body, "detail");
  switch (operation) {
    case "source":
      return isCanonicalSourceAuthorityProblem(response.status, slug, detail);
    case "index":
      return isCanonicalIndexAuthorityProblem(response.status, slug, detail);
    case "event":
      return isCurrentWorkerEventAuthorityProblem(response.status, slug, detail);
  }
}

function workerGenerationHeaders(
  credentials: AgentWorkerRuntimeOwnershipProbeCredentials,
): Record<string, string> {
  const runEventPayload = readJwtPayload(credentials.runEventToken);
  const terminalPayload = readJwtPayload(credentials.runTerminalToken);
  let generation: string | undefined;
  if (typeof runEventPayload?.dispatchNonce === "string") {
    generation = runEventPayload.dispatchNonce;
  } else if (typeof terminalPayload?.dispatchNonce === "string") {
    generation = terminalPayload.dispatchNonce;
  }
  if (!generation) {
    throw new Error("worker generation authority is unavailable");
  }
  return { "X-Veryfront-Worker-Generation": generation };
}

function runEventAuthorityHeaders(
  credentials: AgentWorkerRuntimeOwnershipProbeCredentials,
): Record<string, string> {
  return { "X-Veryfront-Run-Event-Token": credentials.runEventToken };
}

function trimTrailingSlash(value: string): string {
  const lastIndex = value.length - 1;
  return lastIndex >= 0 &&
      RuntimeReflectApply(RuntimeStringPrototypeCharCodeAt, value, [lastIndex]) === 47
    ? RuntimeReflectApply(RuntimeStringPrototypeSlice, value, [0, lastIndex]) as string
    : value;
}

function buildProbeRequestUrl(apiUrl: string, path: string): string {
  const base = trimTrailingSlash(apiUrl);
  const baseUrl = new RuntimeURL(base);
  const url = new RuntimeURL(`${base}${path}`);
  const baseOrigin = RuntimeReflectApply(RuntimeURLPrototypeOriginGet, baseUrl, []) as string;
  const urlOrigin = RuntimeReflectApply(RuntimeURLPrototypeOriginGet, url, []) as string;
  if (urlOrigin !== baseOrigin) {
    throw new Error("Agent worker runtime ownership probe URL origin changed");
  }
  return RuntimeReflectApply(RuntimeURLPrototypeHrefGet, url, []) as string;
}

async function requestJsonWire(
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string,
  bodyWire?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  if (pastProbeDeadline(input)) {
    throw new DOMException("Probe operation deadline exceeded", "TimeoutError");
  }
  const signal = RuntimeAbortSignalTimeout(inputTimeout(input));
  const response = await input.fetch(buildProbeRequestUrl(input.apiUrl, path), {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: bodyWire,
  });
  const status = RuntimeReflectApply(RuntimeResponseStatusGet, response, []) as number;
  const ok = RuntimeReflectApply(RuntimeResponseOkGet, response, []) as boolean;
  return { status, ok, body: await readResponseBody(response) };
}

async function requestJson(
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  return await requestJsonWire(
    input,
    method,
    path,
    token,
    body === undefined ? undefined : privateJsonStringify(body),
    extraHeaders,
  );
}

type InstrumentedProbeInput = AgentWorkerRuntimeOwnershipProbeClaimInput & {
  activation?: AgentWorkerRuntimeOwnershipProbeActivation;
  deadlineMs?: number;
};

function inputTimeout(input: AgentWorkerRuntimeOwnershipProbeClaimInput): number {
  const instrumented = input as InstrumentedProbeInput;
  const maxTimeout = instrumented.activation?.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  if (instrumented.deadlineMs === undefined) return maxTimeout;
  return Math.max(1, Math.min(maxTimeout, instrumented.deadlineMs - Date.now()));
}

function pastProbeDeadline(input: AgentWorkerRuntimeOwnershipProbeClaimInput): boolean {
  const deadlineMs = (input as InstrumentedProbeInput).deadlineMs;
  return deadlineMs !== undefined && Date.now() >= deadlineMs;
}

function hasProbeEvent(body: unknown, identity: string): boolean {
  const candidates = body !== null && typeof body === "object" && "data" in body
    ? ownValue(body, "data")
    : body;
  if (!RuntimeArrayIsArray(candidates)) return false;
  return RuntimeReflectApply(RuntimeArrayPrototypeSome, candidates, [
    (item: unknown) =>
      RuntimeReflectApply(RuntimeStringPrototypeIncludes, stableJson(item), [identity]) as boolean,
  ]) as boolean;
}

interface EventSnapshot {
  ok: boolean;
  status?: number;
  body: unknown;
  hash: string;
  containsIdentity: boolean;
  reason?: string;
}

function findStringField(value: unknown, keys: readonly string[], depth = 0): string | undefined {
  if (depth > 8 || value === null || typeof value !== "object") return undefined;
  if (RuntimeArrayIsArray(value)) {
    for (const item of value) {
      const found = findStringField(item, keys, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  for (const key of RuntimeObjectKeys(record)) {
    const found = findStringField(record[key], keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findToolCallId(value: unknown): string | undefined {
  return findStringField(value, [
    "tool_call_id",
    "toolCallId",
    "public_tool_call_id",
    "publicToolCallId",
  ]);
}

function readNextCursor(body: unknown): string | undefined {
  if (body === null || typeof body !== "object" || !("page_info" in body)) return undefined;
  const pageInfo = ownValue(body, "page_info");
  if (pageInfo === null || typeof pageInfo !== "object" || !("next" in pageInfo)) return undefined;
  const next = ownValue(pageInfo, "next");
  return typeof next === "string" && next.length > 0 ? next : undefined;
}

function isEventPage(body: unknown): boolean {
  return body !== null && typeof body === "object" && "data" in body &&
    RuntimeArrayIsArray(ownValue(body, "data"));
}

function errorMessageIncludes(error: unknown, expected: string): boolean {
  if (error === null || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" &&
    (RuntimeReflectApply(RuntimeStringPrototypeIncludes, message, [expected]) as boolean);
}

function fatalCursorError(message: string, cause?: unknown): Error {
  return cause === undefined ? new RuntimeError(message) : new RuntimeError(message, { cause });
}

function readLatestExternalEventSequence(body: unknown): number | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const direct = ownValue(body, "latest_external_event_sequence");
  if (typeof direct === "number" && RuntimeNumberIsSafeInteger(direct) && direct >= 0) {
    return direct;
  }
  const run = ownValue(body, "run");
  if (run !== null && typeof run === "object") {
    const nested = ownValue(run, "latest_external_event_sequence");
    if (typeof nested === "number" && RuntimeNumberIsSafeInteger(nested) && nested >= 0) {
      return nested;
    }
  }
  return undefined;
}

async function readEventSnapshot(
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  token: string,
  identity?: string,
): Promise<EventSnapshot> {
  const bodies: unknown[] = [];
  let containsIdentity = false;
  let cursor: string | undefined;
  let status: number | undefined;
  for (let page = 0; page < 20; page += 1) {
    if (pastProbeDeadline(input)) {
      return {
        ok: false,
        status,
        body: { pages: bodies },
        hash: await safeHash({ pages: bodies }),
        containsIdentity,
        reason: "operation-deadline-exceeded",
      };
    }
    const query = cursor === undefined
      ? "?limit=100"
      : `?limit=100&cursor=${RuntimeEncodeURIComponent(cursor)}`;
    const response = await requestJson(
      input,
      "GET",
      `${eventPath(input.run.canonicalRunId)}${query}`,
      token,
    );
    status = response.status;
    bodies.push(response.body);
    if (!response.ok) {
      return {
        ok: false,
        status,
        body: { pages: bodies },
        hash: await safeHash({ pages: bodies }),
        containsIdentity,
        reason: "event-read-failed",
      };
    }
    if (!isEventPage(response.body)) {
      return {
        ok: false,
        status,
        body: { pages: bodies },
        hash: await safeHash({ pages: bodies }),
        containsIdentity,
        reason: "invalid-event-page",
      };
    }
    if (identity !== undefined && hasProbeEvent(response.body, identity)) containsIdentity = true;
    cursor = readNextCursor(response.body);
    if (cursor === undefined) {
      return {
        ok: true,
        status,
        body: { pages: bodies },
        hash: await safeHash({ pages: bodies }),
        containsIdentity,
      };
    }
  }
  return {
    ok: false,
    status,
    body: { pages: bodies },
    hash: await safeHash({ pages: bodies }),
    containsIdentity,
    reason: "event-pagination-limit",
  };
}

async function retryEventAppendForCursor(
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  token: string,
  bodyWire: string,
  idempotencyKey: string,
): Promise<number | undefined> {
  try {
    const retried = await requestJsonWire(
      input,
      "POST",
      eventPath(input.run.canonicalRunId),
      token,
      bodyWire,
      { "Idempotency-Key": idempotencyKey },
    );
    return retried.ok ? readLatestExternalEventSequence(retried.body) : undefined;
  } catch (error) {
    throw fatalCursorError(
      "Agent worker runtime ownership probe append outcome is ambiguous",
      error,
    );
  }
}

async function probeEventIdempotencyKey(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  identity: string,
  phase: string,
): Promise<string> {
  const hash = await computeHash(
    `${activation.probeId}:${input.workerId}:${input.run.canonicalRunId}:${identity}:${phase}`,
  );
  return `agent-worker-event:${hash}`;
}

function eventPath(canonicalRunId: string): string {
  return `/runs/${RuntimeEncodeURIComponent(canonicalRunId)}/events`;
}

function sourcePath(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  identity: string,
): string {
  return `knowledge/agent-worker-runtime-ownership-probe-20261011/${activation.probeId}/${input.run.canonicalRunId}/${identity}/ownership.md`;
}

function sourceApiPath(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  path: string,
): string {
  return `/projects/${RuntimeEncodeURIComponent(activation.projectId)}/files/${
    RuntimeEncodeURIComponent(path)
  }`;
}

function sourceIndexApiPath(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  path: string,
): string {
  return `/projects/${RuntimeEncodeURIComponent(activation.projectId)}/branches/${
    RuntimeEncodeURIComponent(CANONICAL_KNOWLEDGE_BRANCH)
  }/files/${RuntimeEncodeURIComponent(path)}/index`;
}

function readSourceContent(body: unknown): string | undefined {
  if (body !== null && typeof body === "object") {
    const content = ownValue(body, "content");
    if (typeof content === "string") return content;
  }
  return undefined;
}

function readSourceVersionId(body: unknown): string | undefined {
  return readStringFieldFromRecord(body, ["version_id", "versionId"]);
}

function readSourceFileId(body: unknown): string | undefined {
  return readStringFieldFromRecord(body, ["id", "file_id", "fileId"]);
}

function readStringFieldFromRecord(body: unknown, fields: readonly string[]): string | undefined {
  if (body !== null && typeof body === "object") {
    for (const field of fields) {
      const value = ownValue(body, field);
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return undefined;
}

function readNumberFieldFromRecord(body: unknown, field: string): number | undefined {
  if (body !== null && typeof body === "object") {
    const value = ownValue(body, field);
    if (typeof value === "number" && RuntimeNumberIsSafeInteger(value)) return value;
  }
  return undefined;
}

function readSourceVersionMaterial(body: unknown): unknown {
  if (body === null || typeof body !== "object") return body;
  return {
    id: ownValue(body, "id"),
    version_id: ownValue(body, "version_id"),
    versionId: ownValue(body, "versionId"),
    checksum: ownValue(body, "checksum"),
    path: ownValue(body, "path"),
  };
}

function sourceContent(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  identity: string,
  path: string,
): string {
  return [
    "# Agent worker runtime ownership probe",
    "",
    `probe: ${activation.probeId}`,
    `identity: ${identity}`,
    `worker: ${input.workerId}`,
    `run: ${input.run.runId}`,
    `canonicalRun: ${input.run.canonicalRunId}`,
    `project: ${activation.projectId}`,
    `path: ${path}`,
    "",
    "This staging-only document proves the current external worker claim can publish canonical source and commit the matching knowledge index.",
  ].join("\n");
}

/** Private probe writer owns capture persistence and carries its consumed event cursor. */
async function withProbeEmbeddingCapture(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  operation: () => Promise<AgentWorkerRuntimeOwnershipProbeResult | void>,
): Promise<AgentWorkerRuntimeOwnershipProbeResult | void> {
  if (input.embedder || scoped(activation, input)) return operation();
  const instrumented = withActivation(activation, input);
  let cursor = input.run.latestExternalEventSequence;
  let eventCursor: number | undefined;
  let appended = false;
  let initialized = false;
  let captureOutcomeUnknown = false;
  const assertActive = () => {
    if (captureOutcomeUnknown) {
      throw fatalCursorError("Probe embedding append outcome is ambiguous");
    }
    input.credentials.assertInferenceCredentialActive?.();
    if (pastProbeDeadline(instrumented)) {
      throw new DOMException("Probe operation deadline exceeded", "TimeoutError");
    }
  };
  const capability = createRuntimeObservationWriterCapability({
    scope: {
      runId: input.run.runId,
      canonicalRunId: input.run.canonicalRunId,
      projectId: activation.projectId,
    },
    assertActive: () => {
      if (initialized) assertActive();
    },
  });
  const captureSink: AgentRunEventSink = async (event) => {
    assertActive();
    if (
      event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" || !("kind" in event) ||
      event.kind !== "embedding"
    ) {
      throw new Error("Probe capture writer accepts only native embedding context");
    }
    if (eventCursor === undefined) {
      const ownership = await requestJson(
        instrumented,
        "GET",
        `/runs/${input.run.canonicalRunId}/runtime/recovery-ownership`,
        input.credentials.authToken,
        undefined,
        { "X-Veryfront-Run-Terminal-Token": input.credentials.runTerminalToken },
      );
      if (!ownership.ok) throw new Error("Probe embedding writer ownership is unavailable");
      const current = getRecoveryOwnershipReceiptSchema().parse(ownership.body);
      const generation = readJwtPayload(input.credentials.runEventToken)?.dispatchNonce ??
        readJwtPayload(input.credentials.runTerminalToken)?.dispatchNonce;
      if (
        current.identity.projectId !== activation.projectId ||
        current.identity.canonicalRunId !== input.run.canonicalRunId ||
        current.identity.publicRunId !== input.run.runId ||
        current.identity.agentId !== input.run.agentId ||
        current.generation.workerId !== input.workerId ||
        current.generation.dispatchNonce !== generation ||
        current.acknowledgedExternalSequence < cursor
      ) throw new Error("Probe embedding writer ownership differs");
      eventCursor = current.acknowledgedEventId;
      cursor = current.acknowledgedExternalSequence;
      assertActive();
    }
    let acknowledged;
    captureOutcomeUnknown = true;
    try {
      acknowledged = await requestJsonWire(
        instrumented,
        "POST",
        `/runs/${input.run.canonicalRunId}/${selectRunEventAppendEndpoint([event])}`,
        input.credentials.runEventToken,
        privateJsonStringify({
          expected_previous_event_id: eventCursor,
          events: [event],
        }),
        { "Idempotency-Key": event.modelCallId },
      );
    } catch (error) {
      throw fatalCursorError("Probe embedding append outcome is ambiguous", error);
    }
    if (!acknowledged.ok) throw fatalCursorError("Probe embedding append outcome is ambiguous");
    if (ownValue(acknowledged.body, "run_id") !== input.run.canonicalRunId) {
      throw fatalCursorError("Probe embedding append outcome is ambiguous");
    }
    const next = readLatestExternalEventSequence(acknowledged.body);
    const nextEvent = ownValue(acknowledged.body, "latest_event_id");
    if (
      next === undefined || next !== cursor || typeof nextEvent !== "number" ||
      !RuntimeNumberIsSafeInteger(nextEvent) || nextEvent <= eventCursor
    ) {
      throw fatalCursorError("Probe embedding append cursor is unavailable");
    }
    const captures = ownValue(acknowledged.body, "model_call_captures");
    const capture = RuntimeArrayIsArray(captures) && captures.length === 1
      ? readModelCallCaptureWireReceipt(captures[0])
      : undefined;
    if (
      !capture || !("kind" in capture) || capture.kind !== "embedding" ||
      !("requestSha256" in capture) ||
      capture.projectId !== activation.projectId ||
      capture.runId !== input.run.canonicalRunId || capture.modelCallId !== event.modelCallId ||
      capture.requestSha256 !== event.embedding.requestSha256
    ) {
      throw fatalCursorError(
        "Probe embedding append outcome is ambiguous: capture acknowledgement differs",
      );
    }
    captureOutcomeUnknown = false;
    assertActive();
    cursor = next;
    eventCursor = nextEvent;
    appended = true;
    return capture;
  };
  bindRuntimeObservationWriterCapability(captureSink, capability);
  initialized = true;
  try {
    const result = await runWithMandatoryRunEventSink(captureSink, operation);
    return appended
      ? {
        latestExternalEventSequence: Math.max(
          cursor,
          result?.latestExternalEventSequence ?? cursor,
        ),
      }
      : result;
  } finally {
    revokeRuntimeObservationWriterCapability(capability);
  }
}

function defaultCanonicalEmbedder(input: AgentWorkerRuntimeOwnershipProbeClaimInput): Embedding {
  const inferenceToken = input.credentials.inferenceToken;
  if (!inferenceToken) throw new Error("Dedicated worker inference authority is required");
  const modelId = `${CANONICAL_KNOWLEDGE_MODEL.provider}/${CANONICAL_KNOWLEDGE_MODEL.name}`;
  return createEmbeddingFacade(
    {},
    `veryfront-cloud/${modelId}`,
    createVeryfrontCloudInferenceEmbeddingModel(modelId, inferenceToken, {
      apiBaseUrl: input.apiUrl,
      // The probe binds its own capture writer, so it captures regardless of the host flag.
      captureModelCalls: true,
      assertInferenceCredentialActive: () => {
        input.credentials.assertInferenceCredentialActive?.();
        if (pastProbeDeadline(input)) {
          throw new DOMException("Probe operation deadline exceeded", "TimeoutError");
        }
      },
    }),
  );
}

function normalizedEmbeddingModel(model: string): string {
  return RuntimeReflectApply(RuntimeStringPrototypeStartsWith, model, [
      "veryfront-cloud/",
    ]) as boolean
    ? RuntimeReflectApply(RuntimeStringPrototypeSlice, model, ["veryfront-cloud/".length]) as string
    : model;
}

function validateCanonicalEmbedder(embedder: Embedding): void {
  const normalized = normalizedEmbeddingModel(embedder.model);
  const expected = `${CANONICAL_KNOWLEDGE_MODEL.provider}/${CANONICAL_KNOWLEDGE_MODEL.name}`;
  if (normalized !== expected) {
    throw new Error("canonical embedding provider or model is unavailable");
  }
}

async function canonicalIndexBody(
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  versionId: string,
  content: string,
) {
  const embedder = input.embedder ?? defaultCanonicalEmbedder(input);
  validateCanonicalEmbedder(embedder);
  if (pastProbeDeadline(input)) {
    throw new DOMException("Probe operation deadline exceeded", "TimeoutError");
  }
  const vectors = await embedder.embedMany([content], {
    signal: RuntimeAbortSignalTimeout(inputTimeout(input)),
  });
  if (pastProbeDeadline(input)) {
    throw new DOMException("Probe operation deadline exceeded", "TimeoutError");
  }
  const vector = vectors[0];
  if (
    vectors.length !== 1 || !RuntimeArrayIsArray(vector) ||
    vector.length !== CANONICAL_KNOWLEDGE_MODEL.dimension ||
    RuntimeReflectApply(RuntimeArrayPrototypeSome, vector, [
      (value) =>
        typeof value !== "number" || !RuntimeNumberIsFinite(value) ||
        !RuntimeNumberIsFinite(RuntimeMathFround(value)),
    ]) as boolean
  ) {
    throw new Error("canonical embedding provider returned an invalid 3072-dimensional vector");
  }
  return {
    expected_version_id: versionId,
    chunks: [{
      chunk_index: 0,
      content,
      start_offset: 0,
      end_offset: content.length,
      token_count: Math.max(1, Math.ceil(content.length / 4)),
      metadata: {
        probe: "agent-worker-runtime-ownership",
        indexed_by: "external-agent-worker",
      },
      vector,
    }],
    model: CANONICAL_KNOWLEDGE_MODEL,
  };
}

function validateCanonicalIndexResponse(
  body: unknown,
  input: {
    fileId: string;
    versionId: string;
    sourcePath: string;
    sourceChecksum?: string;
    indexedChunkCount: number;
  },
): string | undefined {
  const fileId = readStringFieldFromRecord(body, ["file_id", "fileId"]);
  if (fileId !== input.fileId) return "canonical-index-file-mismatch";
  const versionId = readStringFieldFromRecord(body, ["version_id", "versionId"]);
  if (versionId !== input.versionId) return "canonical-index-version-mismatch";
  const path = readStringFieldFromRecord(body, ["path"]);
  if (path !== input.sourcePath) return "canonical-index-path-mismatch";
  const indexedChunkCount = readNumberFieldFromRecord(body, "indexed_chunk_count");
  if (indexedChunkCount !== input.indexedChunkCount) return "canonical-index-chunk-count-mismatch";
  const checksum = readStringFieldFromRecord(body, ["checksum"]);
  if (
    input.sourceChecksum !== undefined &&
    checksum !== input.sourceChecksum
  ) {
    return "canonical-index-checksum-mismatch";
  }
  if (body === null || typeof body !== "object") return "canonical-index-response-invalid";
  const model = ownValue(body, "model");
  if (model === null || typeof model !== "object") return "canonical-index-model-missing";
  const modelName = ownValue(model, "name");
  const modelProvider = ownValue(model, "provider");
  const modelDimension = ownValue(model, "dimension");
  if (
    modelName !== CANONICAL_KNOWLEDGE_MODEL.name ||
    modelProvider !== CANONICAL_KNOWLEDGE_MODEL.provider ||
    modelDimension !== CANONICAL_KNOWLEDGE_MODEL.dimension
  ) {
    return "canonical-index-model-mismatch";
  }
  return undefined;
}

function validateCanonicalIndexStateResponse(
  body: unknown,
  input: { sourcePath: string; fileId: string; versionId: string },
): string | undefined {
  if (body === null || typeof body !== "object") {
    return "canonical-index-state-response-invalid";
  }
  const data = ownValue(body, "data");
  if (!RuntimeArrayIsArray(data)) return "canonical-index-state-response-invalid";
  const matching = RuntimeReflectApply(RuntimeArrayPrototypeFind, data, [
    (item: unknown) => {
      if (item === null || typeof item !== "object") return false;
      return ownValue(item, "path") === input.sourcePath;
    },
  ]) as unknown;
  if (matching === undefined || matching === null || typeof matching !== "object") {
    return "canonical-index-state-missing";
  }
  if (ownValue(matching, "file_id") !== input.fileId) {
    return "canonical-index-state-file-mismatch";
  }
  if (ownValue(matching, "file_version_id") !== input.versionId) {
    return "canonical-index-state-version-mismatch";
  }
  if (ownValue(matching, "index_ready") !== true) {
    return "canonical-index-state-not-ready";
  }
  return undefined;
}

function isCancelledChildAuthorityProblem(status: number, body: unknown): boolean {
  if (status !== 409 || readProblemSlug(body) !== "state-conflict") return false;
  const detail = readProblemStringField(body, "detail");
  return detail === "Parent run no longer accepts child runs" ||
    detail === "This execution generation is no longer current; stop execution";
}

async function readCanonicalIndexStateHash(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  sourcePathValue: string,
  fileId: string,
  versionId: string,
  token: string,
): Promise<string> {
  const response = await requestJson(
    input,
    "POST",
    `/projects/${RuntimeEncodeURIComponent(activation.projectId)}/knowledge/index-status`,
    token,
    {
      paths: [sourcePathValue],
      lookup_target: { kind: "preview_branch", branch_id: null },
    },
  );
  if (!response.ok) {
    throw new Error(`canonical index state readback failed with HTTP ${response.status}`);
  }
  const invalidIndexStateReason = validateCanonicalIndexStateResponse(response.body, {
    sourcePath: sourcePathValue,
    fileId,
    versionId,
  });
  if (invalidIndexStateReason !== undefined) {
    throw new Error(invalidIndexStateReason);
  }
  return await safeHash(response.body);
}

async function publishCanonicalSourceAndIndex(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  identity: string,
): Promise<{
  sourcePath: string;
  sourceHash: string;
  sourceVersionHash: string;
  indexRequestHash: string;
  indexResponseHash: string;
  replayProof: RetainedCanonicalSourceIndexProof;
}> {
  const path = sourcePath(activation, input, identity);
  const content = sourceContent(activation, input, identity, path);
  const sourceHash = await computeHash(content);
  const sourceWire = privateJsonStringify({ content });
  const source = sourceApiPath(activation, path);
  const published = await requestJsonWire(
    input,
    "PUT",
    source,
    input.credentials.authToken,
    sourceWire,
    runEventAuthorityHeaders(input.credentials),
  );
  if (!published.ok) {
    throw new Error(`canonical source write failed with HTTP ${published.status}`);
  }
  const readback = await requestJson(input, "GET", source, input.credentials.authToken);
  if (!readback.ok) {
    throw new Error(`canonical source readback failed with HTTP ${readback.status}`);
  }
  if (readSourceContent(readback.body) !== content) {
    throw new Error("canonical source readback did not match the published body");
  }
  const versionId = readSourceVersionId(readback.body);
  if (versionId === undefined) {
    throw new Error("canonical source readback did not include an immutable version id");
  }
  const fileId = readSourceFileId(readback.body);
  if (fileId === undefined) {
    throw new Error("canonical source readback did not include an immutable file id");
  }
  const indexBody = await canonicalIndexBody(input, versionId, content);
  const indexWire = privateJsonStringify(indexBody);
  const indexRequestHash = await computeHash(indexWire);
  const indexed = await requestJsonWire(
    input,
    "POST",
    sourceIndexApiPath(activation, path),
    input.credentials.runEventToken,
    indexWire,
  );
  if (!indexed.ok) {
    throw new Error(`canonical index commit failed with HTTP ${indexed.status}`);
  }
  const sourceChecksum = readStringFieldFromRecord(readback.body, ["checksum"]);
  const invalidIndexReason = validateCanonicalIndexResponse(indexed.body, {
    fileId,
    versionId,
    sourcePath: path,
    sourceChecksum,
    indexedChunkCount: 1,
  });
  if (invalidIndexReason !== undefined) {
    throw new Error(invalidIndexReason);
  }
  const sourceVersionHash = await safeHash(readSourceVersionMaterial(readback.body));
  const indexResponseHash = await safeHash(indexed.body);
  const indexStateHash = await readCanonicalIndexStateHash(
    activation,
    input,
    path,
    fileId,
    versionId,
    input.credentials.authToken,
  );
  const beforeHash = await safeHash({
    sourceVersionHash,
    indexRequestHash,
    indexResponseHash,
    indexStateHash,
  });
  return {
    sourcePath: path,
    sourceHash,
    sourceVersionHash,
    indexRequestHash,
    indexResponseHash,
    replayProof: {
      sourcePath: path,
      sourceHash,
      sourceVersionHash,
      sourceFileId: fileId,
      sourceVersionId: versionId,
      indexRequestHash,
      indexResponseHash,
      content,
      sourceWire,
      indexWire,
      readAuthToken: input.credentials.authToken,
      indexStateHash,
      beforeHash,
    },
  };
}

async function proveCanonicalSourceIndexReplayDenied(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  identity: string,
  replayCredentials: AgentWorkerRuntimeOwnershipProbeCredentials,
): Promise<{
  sourcePath: string;
  sourceHash: string;
  sourceVersionHash: string;
  indexRequestHash: string;
  indexResponseHash: string;
  beforeHash: string;
  afterHash: string;
  deniedStatus: number;
  deniedByStatus: boolean;
  eventBeforeHash: string;
  eventBeforeContainsIdentity: boolean;
}> {
  const path = sourcePath(activation, input, identity);
  const content = sourceContent(activation, input, identity, path);
  const sourceHash = await computeHash(content);
  const sourceWire = privateJsonStringify({ content });
  const source = sourceApiPath(activation, path);
  const generationHeaders = workerGenerationHeaders(replayCredentials);

  const published = await requestJsonWire(
    input,
    "PUT",
    source,
    input.credentials.authToken,
    sourceWire,
    runEventAuthorityHeaders(input.credentials),
  );
  if (!published.ok) {
    throw new Error(`canonical replay source setup failed with HTTP ${published.status}`);
  }
  const readback = await requestJson(input, "GET", source, input.credentials.authToken);
  if (!readback.ok || readSourceContent(readback.body) !== content) {
    throw new Error("canonical replay source setup readback failed");
  }
  const versionId = readSourceVersionId(readback.body);
  if (versionId === undefined) {
    throw new Error("canonical replay source setup did not include an immutable version id");
  }
  const fileId = readSourceFileId(readback.body);
  if (fileId === undefined) {
    throw new Error("canonical replay source setup did not include an immutable file id");
  }
  const indexBody = await canonicalIndexBody(input, versionId, content);
  const indexWire = privateJsonStringify(indexBody);
  const indexRequestHash = await computeHash(indexWire);
  const indexed = await requestJsonWire(
    input,
    "POST",
    sourceIndexApiPath(activation, path),
    input.credentials.runEventToken,
    indexWire,
  );
  if (!indexed.ok) {
    throw new Error(`canonical replay index setup failed with HTTP ${indexed.status}`);
  }
  const sourceChecksum = readStringFieldFromRecord(readback.body, ["checksum"]);
  const invalidIndexReason = validateCanonicalIndexResponse(indexed.body, {
    fileId,
    versionId,
    sourcePath: path,
    sourceChecksum,
    indexedChunkCount: 1,
  });
  if (invalidIndexReason !== undefined) throw new Error(invalidIndexReason);

  const sourceVersionHash = await safeHash(readSourceVersionMaterial(readback.body));
  const indexResponseHash = await safeHash(indexed.body);
  const indexStateHash = await readCanonicalIndexStateHash(
    activation,
    input,
    path,
    fileId,
    versionId,
    input.credentials.authToken,
  );
  const beforeHash = await safeHash({
    sourceVersionHash,
    indexRequestHash,
    indexResponseHash,
    indexStateHash,
  });

  // Legitimate setup includes native capture; the denial baseline must precede
  // every stale source/index/event attempt, rather than precede that setup.
  const eventBefore = await readEventSnapshot(input, input.credentials.authToken, identity);
  if (!eventBefore.ok) throw new Error("canonical replay event baseline is unavailable");

  const replaySource = await requestJsonWire(
    input,
    "PUT",
    source,
    replayCredentials.authToken,
    sourceWire,
    { ...generationHeaders, ...runEventAuthorityHeaders(replayCredentials) },
  );
  const replayIndex = await requestJsonWire(
    input,
    "POST",
    sourceIndexApiPath(activation, path),
    replayCredentials.runEventToken,
    indexWire,
    generationHeaders,
  );
  const afterReadback = await requestJson(input, "GET", source, input.credentials.authToken);
  if (!afterReadback.ok || readSourceContent(afterReadback.body) !== content) {
    throw new Error("canonical replay source after-readback failed");
  }
  const afterSourceVersionHash = await safeHash(readSourceVersionMaterial(afterReadback.body));
  const afterIndexStateHash = await readCanonicalIndexStateHash(
    activation,
    input,
    path,
    fileId,
    versionId,
    input.credentials.authToken,
  );
  const afterHash = await safeHash({
    sourceVersionHash: afterSourceVersionHash,
    indexRequestHash,
    indexResponseHash,
    indexStateHash: afterIndexStateHash,
  });
  const sourceDenied = isReplayAuthorityDenied(replaySource, "source");
  const indexDenied = isReplayAuthorityDenied(replayIndex, "index");
  return {
    sourcePath: path,
    sourceHash,
    sourceVersionHash,
    indexRequestHash,
    indexResponseHash,
    beforeHash,
    afterHash,
    deniedStatus: sourceDenied ? replaySource.status : replayIndex.status,
    deniedByStatus: sourceDenied && indexDenied && beforeHash === afterHash,
    eventBeforeHash: eventBefore.hash,
    eventBeforeContainsIdentity: eventBefore.containsIdentity,
  };
}

async function proveRetainedCanonicalSourceIndexReplayDenied(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  proof: RetainedCanonicalSourceIndexProof,
  replayCredentials: AgentWorkerRuntimeOwnershipProbeCredentials,
): Promise<{
  sourcePath: string;
  sourceHash: string;
  sourceVersionHash: string;
  indexRequestHash: string;
  indexResponseHash: string;
  beforeHash: string;
  afterHash: string;
  deniedStatus: number;
  deniedByStatus: boolean;
}> {
  const generationHeaders = workerGenerationHeaders(replayCredentials);
  const replaySource = await requestJsonWire(
    input,
    "PUT",
    sourceApiPath(activation, proof.sourcePath),
    replayCredentials.authToken,
    proof.sourceWire,
    { ...generationHeaders, ...runEventAuthorityHeaders(replayCredentials) },
  );
  const replayIndex = await requestJsonWire(
    input,
    "POST",
    sourceIndexApiPath(activation, proof.sourcePath),
    replayCredentials.runEventToken,
    proof.indexWire,
    generationHeaders,
  );
  const afterReadback = await requestJson(
    input,
    "GET",
    sourceApiPath(activation, proof.sourcePath),
    proof.readAuthToken,
  );
  if (!afterReadback.ok || readSourceContent(afterReadback.body) !== proof.content) {
    throw new Error("retained canonical replay source after-readback failed");
  }
  const afterSourceVersionHash = await safeHash(readSourceVersionMaterial(afterReadback.body));
  const afterIndexStateHash = await readCanonicalIndexStateHash(
    activation,
    input,
    proof.sourcePath,
    proof.sourceFileId,
    proof.sourceVersionId,
    proof.readAuthToken,
  );
  const afterHash = await safeHash({
    sourceVersionHash: afterSourceVersionHash,
    indexRequestHash: proof.indexRequestHash,
    indexResponseHash: proof.indexResponseHash,
    indexStateHash: afterIndexStateHash,
  });
  const sourceDenied = isReplayAuthorityDenied(replaySource, "source");
  const indexDenied = isReplayAuthorityDenied(replayIndex, "index");
  return {
    sourcePath: proof.sourcePath,
    sourceHash: proof.sourceHash,
    sourceVersionHash: proof.sourceVersionHash,
    indexRequestHash: proof.indexRequestHash,
    indexResponseHash: proof.indexResponseHash,
    beforeHash: proof.beforeHash,
    afterHash,
    deniedStatus: sourceDenied ? replaySource.status : replayIndex.status,
    deniedByStatus: sourceDenied && indexDenied && proof.beforeHash === afterHash,
  };
}

function scoped(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  options: { requireLiveLeaseBudget?: boolean } = {},
): string | undefined {
  if (Date.now() >= activation.expiresAtMs) return "activation-expired";
  if (options.requireLiveLeaseBudget !== false) {
    if (input.run.leaseExpiresAtMs !== undefined && input.run.leaseExpiresAtMs !== null) {
      if (Date.now() >= input.run.leaseExpiresAtMs - 1_000) return "lease-deadline-expired";
    }
  }
  if (activation.workerId !== undefined && activation.workerId !== input.workerId) {
    return "worker-scope-mismatch";
  }
  if (input.run.projectId !== activation.projectId) return "project-scope-mismatch";
  return undefined;
}

function toReceiptBase(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  phase: AgentWorkerRuntimeOwnershipProbePhase,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
): Omit<AgentWorkerRuntimeOwnershipProbeReceipt, "status"> {
  return {
    probe: "agent-worker-runtime-ownership",
    probeId: activation.probeId,
    phase,
    workerId: input.workerId,
    runId: input.run.runId,
    canonicalRunId: input.run.canonicalRunId,
    projectId: input.run.projectId ?? undefined,
  };
}

function phaseDeadlineMs(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  options: { includeLeaseDeadline?: boolean } = {},
): number {
  let deadlineMs = Math.min(Date.now() + activation.operationTimeoutMs, activation.expiresAtMs);
  if (options.includeLeaseDeadline !== false) {
    if (input.run.leaseExpiresAtMs !== undefined && input.run.leaseExpiresAtMs !== null) {
      deadlineMs = Math.min(deadlineMs, input.run.leaseExpiresAtMs - 1_000);
    }
  }
  return deadlineMs;
}

function withActivation(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  options: { includeLeaseDeadline?: boolean } = {},
): InstrumentedProbeInput {
  return {
    apiUrl: input.apiUrl,
    fetch: input.fetch,
    workerId: input.workerId,
    run: input.run,
    credentials: input.credentials,
    ...(input.embedder ? { embedder: input.embedder } : {}),
    activation,
    deadlineMs: phaseDeadlineMs(activation, input, options),
  };
}

function appendFailureStatus(response: { status: number }): "skipped" | "error" {
  return response.status === 401 || response.status === 403 ? "skipped" : "error";
}

function appendFailureReason(
  response: { status: number },
): "event-writer-denied" | "append-failed" {
  return response.status === 401 || response.status === 403
    ? "event-writer-denied"
    : "append-failed";
}

function indexedProbeFailureReason(ok: boolean, after: { reason?: string }): string | undefined {
  if (ok) return undefined;
  return after.reason ?? "probe-event-not-indexed";
}

function rethrowFatalAppendFailure(error: unknown): void {
  if (
    errorMessageIncludes(error, "append cursor is unavailable") ||
    errorMessageIncludes(error, "append outcome is ambiguous")
  ) throw error;
}

async function currentWriteIndex(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  sink: AgentWorkerRuntimeOwnershipProbeReceiptSink,
  input: AgentWorkerRuntimeOwnershipProbeClaimInput,
  retainedCanonicalByRun: Map<string, RetainedCanonicalSourceIndexProof>,
): Promise<AgentWorkerRuntimeOwnershipProbeResult | void> {
  const base = toReceiptBase(activation, "canonical-source-index", input);
  const skipReason = scoped(activation, input);
  if (skipReason) {
    sink({ ...base, status: "skipped", reason: skipReason });
    return;
  }
  let committedLatestExternalEventSequence: number | undefined;
  let appendAttempted = false;
  let retryAppendWire: string | undefined;
  let retryAppendIdempotencyKey: string | undefined;
  try {
    const instrumented = withActivation(activation, input);
    const before = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
    );
    if (!before.ok) {
      sink({ ...base, status: "error", eventBeforeHash: before.hash, reason: before.reason });
      return;
    }
    const identity = `${activation.probeId}:${input.workerId}:${input.run.runId}:${Date.now()}`;
    const canonical = await publishCanonicalSourceAndIndex(activation, instrumented, identity);
    RuntimeReflectApply(RuntimeMapPrototypeSet, retainedCanonicalByRun, [
      input.run.runId,
      canonical.replayProof,
    ]);
    const event = {
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "veryfront.agent_worker.runtime_ownership.canonical_source_index",
      value: {
        probe: "agent-worker-runtime-ownership",
        probeId: activation.probeId,
        identity,
        workerId: input.workerId,
        runId: input.run.runId,
        canonicalRunId: input.run.canonicalRunId,
        sourcePath: canonical.sourcePath,
        sourceHash: canonical.sourceHash,
      },
    };
    if (pastProbeDeadline(instrumented)) {
      sink({
        ...base,
        status: "error",
        eventBeforeHash: before.hash,
        sourcePath: canonical.sourcePath,
        sourceHash: canonical.sourceHash,
        sourceVersionHash: canonical.sourceVersionHash,
        indexRequestHash: canonical.indexRequestHash,
        indexResponseHash: canonical.indexResponseHash,
        reason: "operation-deadline-exceeded",
      });
      return;
    }
    const appendBody = { events: [event] };
    const appendIdempotencyKey = await probeEventIdempotencyKey(
      activation,
      input,
      identity,
      "claim",
    );
    retryAppendWire = privateJsonStringify(appendBody);
    retryAppendIdempotencyKey = appendIdempotencyKey;
    appendAttempted = true;
    const appended = await requestJsonWire(
      instrumented,
      "POST",
      eventPath(input.run.canonicalRunId),
      input.credentials.runEventToken,
      retryAppendWire,
      { "Idempotency-Key": appendIdempotencyKey },
    );
    if (!appended.ok) {
      sink({
        ...base,
        status: appendFailureStatus(appended),
        eventBeforeHash: before.hash,
        sourcePath: canonical.sourcePath,
        sourceHash: canonical.sourceHash,
        sourceVersionHash: canonical.sourceVersionHash,
        indexRequestHash: canonical.indexRequestHash,
        indexResponseHash: canonical.indexResponseHash,
        eventResponseHash: await safeHash(appended.body),
        deniedStatus: appended.status,
        reason: appendFailureReason(appended),
      });
      return;
    }
    committedLatestExternalEventSequence = readLatestExternalEventSequence(appended.body);
    committedLatestExternalEventSequence ??= await retryEventAppendForCursor(
      instrumented,
      input.credentials.runEventToken,
      retryAppendWire,
      appendIdempotencyKey,
    );
    if (committedLatestExternalEventSequence === undefined) {
      sink({
        ...base,
        status: "error",
        eventBeforeHash: before.hash,
        sourcePath: canonical.sourcePath,
        sourceHash: canonical.sourceHash,
        sourceVersionHash: canonical.sourceVersionHash,
        indexRequestHash: canonical.indexRequestHash,
        indexResponseHash: canonical.indexResponseHash,
        eventResponseHash: await safeHash(appended.body),
        reason: "append-cursor-unavailable",
      });
      throw fatalCursorError("Agent worker runtime ownership probe append cursor is unavailable");
    }
    const after = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
      identity,
    );
    const ok = after.ok && after.containsIdentity;
    sink({
      ...base,
      status: ok ? "ok" : "error",
      eventBeforeHash: before.hash,
      eventAfterHash: after.hash,
      sourcePath: canonical.sourcePath,
      sourceHash: canonical.sourceHash,
      sourceVersionHash: canonical.sourceVersionHash,
      indexRequestHash: canonical.indexRequestHash,
      indexResponseHash: canonical.indexResponseHash,
      eventResponseHash: await safeHash(appended.body),
      reason: indexedProbeFailureReason(ok, after),
    });
    return { latestExternalEventSequence: committedLatestExternalEventSequence };
  } catch (error) {
    rethrowFatalAppendFailure(error);
    sink({ ...base, status: "error", errorType: classifyError(error) });
    if (committedLatestExternalEventSequence !== undefined) {
      return { latestExternalEventSequence: committedLatestExternalEventSequence };
    }
    if (!appendAttempted) return;
    if (retryAppendWire !== undefined && retryAppendIdempotencyKey !== undefined) {
      committedLatestExternalEventSequence = await retryEventAppendForCursor(
        withActivation(activation, input),
        input.credentials.runEventToken,
        retryAppendWire,
        retryAppendIdempotencyKey,
      );
      if (committedLatestExternalEventSequence !== undefined) {
        return { latestExternalEventSequence: committedLatestExternalEventSequence };
      }
    }
    throw fatalCursorError("Agent worker runtime ownership probe append outcome is ambiguous");
  }
}

async function replacedGenerationDenied(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  sink: AgentWorkerRuntimeOwnershipProbeReceiptSink,
  input: AgentWorkerRuntimeOwnershipProbeRenewInput,
): Promise<AgentWorkerRuntimeOwnershipProbeResult | void> {
  const base = toReceiptBase(activation, "replaced-generation-denial", input);
  const skipReason = scoped(activation, input);
  if (skipReason) {
    sink({ ...base, status: "skipped", reason: skipReason });
    return;
  }
  if (!input.previousCredentials) {
    sink({ ...base, status: "skipped", reason: "no-previous-generation" });
    return;
  }
  if (input.previousCredentials.runEventToken === input.credentials.runEventToken) {
    sink({ ...base, status: "skipped", reason: "same-generation" });
    return;
  }
  let committedLatestExternalEventSequence: number | undefined;
  let appendOutcomeAmbiguous = false;
  let retryAppendWire: string | undefined;
  let retryAppendIdempotencyKey: string | undefined;
  try {
    const instrumented = withActivation(activation, input);
    const before = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
    );
    if (!before.ok) {
      sink({ ...base, status: "error", eventBeforeHash: before.hash, reason: before.reason });
      return;
    }
    const staleIdentity =
      `${activation.probeId}:stale:${input.workerId}:${input.run.runId}:${Date.now()}`;
    const canonicalReplay = await proveCanonicalSourceIndexReplayDenied(
      activation,
      instrumented,
      staleIdentity,
      input.previousCredentials,
    );
    const appendBody = {
      events: [{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "veryfront.agent_worker.runtime_ownership.stale_generation",
        value: {
          probe: "agent-worker-runtime-ownership",
          probeId: activation.probeId,
          staleIdentity,
        },
      }],
    };
    const appendIdempotencyKey = await probeEventIdempotencyKey(
      activation,
      input,
      staleIdentity,
      "renew",
    );
    retryAppendWire = privateJsonStringify(appendBody);
    retryAppendIdempotencyKey = appendIdempotencyKey;
    appendOutcomeAmbiguous = true;
    const denied = await requestJsonWire(
      instrumented,
      "POST",
      eventPath(input.run.canonicalRunId),
      input.previousCredentials.runEventToken,
      retryAppendWire,
      { "Idempotency-Key": appendIdempotencyKey },
    );
    appendOutcomeAmbiguous = false;
    committedLatestExternalEventSequence = denied.ok
      ? readLatestExternalEventSequence(denied.body)
      : undefined;
    if (denied.ok && committedLatestExternalEventSequence === undefined) {
      committedLatestExternalEventSequence = await retryEventAppendForCursor(
        instrumented,
        input.previousCredentials.runEventToken,
        retryAppendWire,
        appendIdempotencyKey,
      );
    }
    if (denied.ok && committedLatestExternalEventSequence === undefined) {
      sink({
        ...base,
        status: "error",
        eventBeforeHash: before.hash,
        eventResponseHash: await safeHash(denied.body),
        deniedStatus: denied.status,
        reason: "append-cursor-unavailable",
      });
      throw fatalCursorError("Agent worker runtime ownership probe append cursor is unavailable");
    }
    const after = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
      staleIdentity,
    );
    const eventBeforeHash = canonicalReplay.eventBeforeHash;
    const eventAfterHash = after.hash;
    const deniedByStatus = isReplayAuthorityDenied(denied, "event");
    const eventsUnchanged = before.ok && after.ok && eventBeforeHash === eventAfterHash &&
      canonicalReplay.eventBeforeContainsIdentity === after.containsIdentity;
    const ok = deniedByStatus && eventsUnchanged && canonicalReplay.deniedByStatus;
    sink({
      ...base,
      status: ok ? "ok" : "error",
      beforeHash: canonicalReplay.beforeHash,
      afterHash: canonicalReplay.afterHash,
      sourcePath: canonicalReplay.sourcePath,
      sourceHash: canonicalReplay.sourceHash,
      sourceVersionHash: canonicalReplay.sourceVersionHash,
      indexRequestHash: canonicalReplay.indexRequestHash,
      indexResponseHash: canonicalReplay.indexResponseHash,
      eventBeforeHash,
      eventAfterHash,
      eventResponseHash: await safeHash(denied.body),
      deniedStatus: denied.status,
      reason: ok ? undefined : "stale-generation-mutated-source-index-or-events",
    });
    if (!deniedByStatus && committedLatestExternalEventSequence !== undefined) {
      return { latestExternalEventSequence: committedLatestExternalEventSequence };
    }
  } catch (error) {
    rethrowFatalAppendFailure(error);
    sink({ ...base, status: "error", errorType: classifyError(error) });
    if (committedLatestExternalEventSequence !== undefined) {
      return { latestExternalEventSequence: committedLatestExternalEventSequence };
    }
    if (!appendOutcomeAmbiguous) return;
    if (retryAppendWire !== undefined && retryAppendIdempotencyKey !== undefined) {
      committedLatestExternalEventSequence = await retryEventAppendForCursor(
        withActivation(activation, input),
        input.previousCredentials.runEventToken,
        retryAppendWire,
        retryAppendIdempotencyKey,
      );
      if (committedLatestExternalEventSequence !== undefined) {
        return { latestExternalEventSequence: committedLatestExternalEventSequence };
      }
    }
    throw fatalCursorError(
      "Agent worker runtime ownership probe stale generation outcome is ambiguous",
    );
  }
}

async function expiredLeaseDenied(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  sink: AgentWorkerRuntimeOwnershipProbeReceiptSink,
  input: AgentWorkerRuntimeOwnershipProbeLeaseLostInput,
  retainedCanonicalByRun: Map<string, RetainedCanonicalSourceIndexProof>,
): Promise<void> {
  const base = toReceiptBase(activation, "expired-lease-denial", input);
  const skipReason = scoped(activation, input, { requireLiveLeaseBudget: false });
  if (skipReason) {
    sink({ ...base, status: "skipped", reason: skipReason });
    return;
  }
  try {
    const instrumented = withActivation(activation, input, { includeLeaseDeadline: false });
    const staleIdentity =
      `${activation.probeId}:expired:${input.workerId}:${input.run.runId}:${Date.now()}`;
    const retained = RuntimeReflectApply(RuntimeMapPrototypeGet, retainedCanonicalByRun, [
      input.run.runId,
    ]) as RetainedCanonicalSourceIndexProof | undefined;
    let canonicalReplay;
    if (retained) {
      canonicalReplay = await proveRetainedCanonicalSourceIndexReplayDenied(
        activation,
        instrumented,
        retained,
        input.credentials,
      );
    } else if (input.currentCredentials) {
      canonicalReplay = await proveCanonicalSourceIndexReplayDenied(
        activation,
        { ...instrumented, credentials: input.currentCredentials },
        staleIdentity,
        input.credentials,
      );
    } else {
      throw new Error(
        "current or retained worker authority is required to prove expired lease source/index immutability",
      );
    }
    const denied = await requestJson(
      instrumented,
      "POST",
      eventPath(input.run.canonicalRunId),
      input.credentials.runEventToken,
      {
        events: [{
          type: "RUNTIME_EVENT_RECORDED",
          runtime: "veryfront",
          kind: "veryfront.agent_worker.runtime_ownership.expired_lease",
          value: {
            probe: "agent-worker-runtime-ownership",
            probeId: activation.probeId,
            staleIdentity,
          },
        }],
      },
      workerGenerationHeaders(input.credentials),
    );
    const deniedByStatus = isReplayAuthorityDenied(denied, "event");
    const ok = deniedByStatus && canonicalReplay.deniedByStatus;
    sink({
      ...base,
      status: ok ? "ok" : "error",
      beforeHash: canonicalReplay.beforeHash,
      afterHash: canonicalReplay.afterHash,
      sourcePath: canonicalReplay.sourcePath,
      sourceHash: canonicalReplay.sourceHash,
      sourceVersionHash: canonicalReplay.sourceVersionHash,
      indexRequestHash: canonicalReplay.indexRequestHash,
      indexResponseHash: canonicalReplay.indexResponseHash,
      eventResponseHash: await safeHash(denied.body),
      deniedStatus: denied.status,
      reason: ok ? undefined : "expired-lease-source-index-or-event-write-not-denied",
    });
  } catch (error) {
    sink({ ...base, status: "error", errorType: classifyError(error) });
  }
}

async function cancelledChildIdempotencyKey(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  input: AgentWorkerRuntimeOwnershipProbeCancelledInput,
): Promise<string> {
  const hash = await computeHash(
    `${activation.probeId}:${input.workerId}:${input.run.runId}:cancelled-child`,
  );
  return `agent-worker-child:${hash}`;
}

async function cancelledChildDenied(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  sink: AgentWorkerRuntimeOwnershipProbeReceiptSink,
  input: AgentWorkerRuntimeOwnershipProbeCancelledInput,
): Promise<void> {
  const base = toReceiptBase(activation, "cancelled-child-denial", input);
  const skipReason = scoped(activation, input);
  if (skipReason) {
    sink({ ...base, status: "skipped", reason: skipReason });
    return;
  }
  try {
    const instrumented = withActivation(activation, input);
    const before = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
    );
    if (!before.ok) {
      sink({ ...base, status: "error", eventBeforeHash: before.hash, reason: before.reason });
      return;
    }
    const toolCallId = activation.childToolCallId ?? findToolCallId(before.body);
    if (toolCallId === undefined) {
      sink({
        ...base,
        status: "error",
        eventBeforeHash: before.hash,
        reason: "missing-child-invocation-reference",
      });
      return;
    }
    const child = await requestJson(
      instrumented,
      "POST",
      "/runs",
      input.credentials.authToken,
      {
        project_id: input.run.projectId,
        target: { type: "task", id: "agent-worker-runtime-ownership-probe" },
        parent_run_id: input.run.canonicalRunId,
        tool_call_id: toolCallId,
        title: "agent worker runtime ownership stale child denial probe",
        input: { probe: "agent-worker-runtime-ownership", probeId: activation.probeId },
      },
      {
        "Idempotency-Key": await cancelledChildIdempotencyKey(activation, input),
        "X-Veryfront-Run-Terminal-Token": input.credentials.runTerminalToken,
      },
    );
    const after = await readEventSnapshot(
      instrumented,
      input.credentials.authToken,
    );
    const beforeHash = before.hash;
    const afterHash = after.hash;
    const deniedByStatus = isCancelledChildAuthorityProblem(child.status, child.body);
    const unchanged = before.ok && after.ok && beforeHash === afterHash;
    sink({
      ...base,
      status: deniedByStatus && unchanged ? "ok" : "error",
      beforeHash,
      afterHash,
      childCreateResponseHash: await safeHash(child.body),
      deniedStatus: child.status,
      reason: deniedByStatus && unchanged
        ? undefined
        : before.reason ?? after.reason ?? "cancelled-child-create-not-denied",
    });
  } catch (error) {
    sink({ ...base, status: "error", errorType: classifyError(error) });
  }
}

async function redactReceiptIdentifier(
  redacted: Record<string, unknown>,
  field: "workerId" | "runId" | "canonicalRunId" | "projectId" | "sourcePath",
  value: string | undefined,
): Promise<void> {
  if (value === undefined) return;
  delete redacted[field];
  redacted[`${field}Hash`] = await computeHash(value);
}

/**
 * Log form of a receipt. Account and execution identifiers are replaced by
 * their hashes, which still correlate receipts of one run. A custom sink
 * receives the unredacted receipt.
 */
async function redactAgentWorkerRuntimeOwnershipProbeReceipt(
  receipt: AgentWorkerRuntimeOwnershipProbeReceipt,
): Promise<Record<string, unknown>> {
  const redacted: Record<string, unknown> = { ...receipt };
  await redactReceiptIdentifier(redacted, "workerId", receipt.workerId);
  await redactReceiptIdentifier(redacted, "runId", receipt.runId);
  await redactReceiptIdentifier(redacted, "canonicalRunId", receipt.canonicalRunId);
  await redactReceiptIdentifier(redacted, "projectId", receipt.projectId);
  await redactReceiptIdentifier(redacted, "sourcePath", receipt.sourcePath);
  return redacted;
}

function defaultReceiptSink(receipt: AgentWorkerRuntimeOwnershipProbeReceipt): void {
  void redactAgentWorkerRuntimeOwnershipProbeReceipt(receipt).then(
    (redacted) => console.info("[agent-worker-runtime-ownership-probe] receipt", redacted),
    // A receipt that cannot be redacted is not logged.
    () => console.info("[agent-worker-runtime-ownership-probe] receipt unavailable"),
  );
}

export function createAgentWorkerRuntimeOwnershipProbe(
  activation: AgentWorkerRuntimeOwnershipProbeActivation,
  sink: AgentWorkerRuntimeOwnershipProbeReceiptSink = defaultReceiptSink,
): AgentWorkerRuntimeOwnershipProbe {
  const retainedCanonicalByRun = new Map<string, RetainedCanonicalSourceIndexProof>();
  const clearExpiredRetention = () => {
    if (Date.now() >= activation.expiresAtMs) {
      RuntimeReflectApply(RuntimeMapPrototypeClear, retainedCanonicalByRun, []);
    }
  };
  return {
    afterClaim: (input) => {
      clearExpiredRetention();
      return withProbeEmbeddingCapture(
        activation,
        input,
        () => currentWriteIndex(activation, sink, input, retainedCanonicalByRun),
      );
    },
    afterRenew: (input) => {
      clearExpiredRetention();
      return withProbeEmbeddingCapture(
        activation,
        input,
        () => replacedGenerationDenied(activation, sink, input),
      );
    },
    async afterLeaseLost(input) {
      clearExpiredRetention();
      try {
        await expiredLeaseDenied(activation, sink, input, retainedCanonicalByRun);
      } finally {
        RuntimeReflectApply(RuntimeMapPrototypeDelete, retainedCanonicalByRun, [input.run.runId]);
      }
    },
    async afterCancelled(input) {
      clearExpiredRetention();
      try {
        await cancelledChildDenied(activation, sink, input);
      } finally {
        RuntimeReflectApply(RuntimeMapPrototypeDelete, retainedCanonicalByRun, [input.run.runId]);
      }
    },
    afterTerminal(input) {
      clearExpiredRetention();
      RuntimeReflectApply(RuntimeMapPrototypeDelete, retainedCanonicalByRun, [input.run.runId]);
      return Promise.resolve();
    },
  };
}

export function createAgentWorkerRuntimeOwnershipProbeFromHostEnv(
  nowMs: number = Date.now(),
  readEnv: AgentWorkerRuntimeOwnershipProbeEnvReader = getHostEnvExcludingEnvFile,
  sink?: AgentWorkerRuntimeOwnershipProbeReceiptSink,
): AgentWorkerRuntimeOwnershipProbe | undefined {
  const activation = readActivationFromEnv(readEnv, nowMs);
  if (!activation) return undefined;
  return createAgentWorkerRuntimeOwnershipProbe(activation, sink);
}
