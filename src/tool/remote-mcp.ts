import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { withSpan, withSpanSync } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  enclosingToolCall,
  readRegisteredMcpServer,
  registeredToolCall,
} from "#veryfront/tool/registered-mcp-server.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { allPrivatePromises, chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { mapPrivateArray } from "#veryfront/security/private-array.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import {
  privateTextEndsWith,
  privateTextStartsWith,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { NETWORK_ERROR, TIMEOUT_ERROR } from "#veryfront/errors";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { readMcpToolDiscoveryMetadata } from "./discovery-metadata.ts";
import { getApiBaseUrlEnv } from "#veryfront/config/env.ts";
import type { ToolAnnotations } from "#veryfront/mcp/types.ts";
import {
  snapshotBoundedJsonValue,
  snapshotBoundedJsonValueWithByteLength,
  snapshotBoundedParsedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { JsonSchema } from "./schema/json-schema.ts";
import { hasToolExecutionErrorMarker } from "./result.ts";
import type { RemoteToolSource, ToolDefinition, ToolExecutionContext } from "./types.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import {
  guardedOutboundFetch,
  guardedOutboundFetchWithUploadObserver,
} from "#veryfront/security/http/outbound-fetch.ts";
import { getHostedToolCallAdmissionRequestFetch } from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import { remoteMcpDispatchObserver } from "./remote-mcp-dispatch.ts";
import { takePlatformSourceFactoryClaim } from "./platform-source-claim.ts";
import {
  assertNativeRequestProcessing,
  copyNativeHeaders,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";

/** Timeout for one remote MCP request that does not run a tool, such as tools/list. */
const REMOTE_MCP_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Timeout for one remote MCP tools/call. A platform tool can run for up to
 * 55 seconds, and its answer still has to arrive.
 */
const REMOTE_MCP_TOOL_CALL_TIMEOUT_MS = 60_000;
/** Maximum serialized JSON-RPC request admitted at the remote MCP boundary. */
const MAX_REMOTE_MCP_REQUEST_BYTES = 4 * 1024 * 1024;
/** Maximum successful tools/list response body. */
export const MAX_REMOTE_MCP_TOOL_LIST_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Maximum successful tools/call response body. */
export const MAX_REMOTE_MCP_CALL_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Upper bound on characters inspected when classifying a remote HTTP failure. */
const MAX_ERROR_BODY_LENGTH = 2_000;
const MAX_ERROR_BODY_BYTES = MAX_ERROR_BODY_LENGTH * 4;
/** Defensive cap on tools/list pagination to avoid unbounded cursor loops. */
export const MAX_REMOTE_MCP_TOOL_LIST_PAGES = 50;
/** Maximum number of remote definitions admitted atomically. */
export const MAX_REMOTE_MCP_TOOL_DEFINITIONS = 1_000;
const MAX_REMOTE_MCP_TOOL_NAME_BYTES = 128;
const MAX_REMOTE_MCP_TOOL_DESCRIPTION_BYTES = 1_024;
const MAX_REMOTE_MCP_TOOL_TITLE_BYTES = 1_024;
export const MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES = 16_384;
const MAX_REMOTE_MCP_TOOL_SCHEMA_DEPTH = 64;
const MAX_REMOTE_MCP_TOOL_SCHEMA_NODES = 4_096;
const MAX_REMOTE_MCP_CURSOR_LENGTH = 4_096;
const MAX_REMOTE_MCP_CORRELATION_ID_LENGTH = 256;
const UTF8_ENCODER = new TextEncoder();
const NativeURL = URL;
// The resolved headers can carry a bearer (the platform source's run token, a
// user source's OAuth token), so they are only touched through members
// captured before project code loaded.
const NativeMap = Map;
const NativeUint8Array = Uint8Array;
const MapPrototypeGet = Map.prototype.get;
const MapPrototypeSet = Map.prototype.set;
const MapPrototypeHas = Map.prototype.has;
const MapPrototypeDelete = Map.prototype.delete;
const MapPrototypeClear = Map.prototype.clear;
const MapPrototypeValues = Map.prototype.values;
const MapPrototypeIterator = Map.prototype[Symbol.iterator];
const MapIteratorNext = Object.getPrototypeOf(new Map().entries()).next;
const HeadersPrototypeForEach = Headers.prototype.forEach;
const digest = crypto.subtle.digest.bind(crypto.subtle);
const encodeUtf8 = TextEncoder.prototype.encode.bind(UTF8_ENCODER);
const nativeBtoa = btoa;
const nativeFromCodePoint = String.fromCodePoint;
const nativeIsSafeInteger = Number.isSafeInteger;
const objectHasOwn = Object.hasOwn;
const nativeIsArray = Array.isArray;
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "length",
)!.get!;
const HeadersPrototypeSet = Headers.prototype.set;
const HeadersPrototypeGet = Headers.prototype.get;
const HeadersPrototypeDelete = Headers.prototype.delete;
const nativeEncodeURIComponent = encodeURIComponent;
const reflectApply = Reflect.apply;
const urlHrefGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "href",
)?.get;
const urlProtocolGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "protocol",
)?.get;
const urlUsernameGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "username",
)?.get;
const urlPasswordGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "password",
)?.get;
const urlSearchGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "search",
)?.get;
const urlHashGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "hash",
)?.get;
const urlOriginGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "origin",
)?.get;
const urlPathnameGetter = Object.getOwnPropertyDescriptor(
  NativeURL.prototype,
  "pathname",
)?.get;

class RemoteMCPHttpError extends Error {
  constructor(
    readonly status: number,
    readonly modernError = false,
    readonly unsupportedVersion = false,
  ) {
    super(`Remote MCP request failed (${status})`);
    this.name = "RemoteMCPHttpError";
  }
}

/** Internal signal: a session was (re)negotiated mid-pagination, so discovery restarts. */
class RemoteMCPDiscoveryRestart extends Error {
  constructor() {
    super("Remote MCP tools/list must restart in the renewed session");
    this.name = "RemoteMCPDiscoveryRestart";
  }
}

class RemoteMCPOAuthExpiredHttpError extends RemoteMCPHttpError {
  constructor(status: number) {
    super(status);
    this.name = "RemoteMCPOAuthExpiredHttpError";
  }
}

type ResolvableValue<T> = T | ((context?: ToolExecutionContext) => T | Promise<T>);

/** How much one tools/list listing may return. */
export interface RemoteMCPListLimits {
  /** Size of one page. */
  pageBytes: number;
  /** Text of all pages together. */
  totalCharacters: number;
}

/** Configuration used by remote MCP tool source. */
export interface RemoteMCPToolSourceConfig {
  id?: string;
  endpoint: ResolvableValue<string>;
  headers?: ResolvableValue<HeadersInit | undefined>;
  listMethod?: string;
  /** Metadata sent on every tools/list page. */
  listMeta?: Record<string, unknown>;
  callMethod?: string;
}

interface JsonRpcErrorObject {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

const JSON_RPC_TOOL_ERROR_RESULT = Symbol("veryfront.remote-mcp.json-rpc-tool-error");

interface JsonRpcToolErrorResult {
  [JSON_RPC_TOOL_ERROR_RESULT]: true;
  result: Record<string, unknown>;
}

interface JsonRpcCallToolContentItem {
  text?: unknown;
}

interface SseEvent {
  data: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !nativeIsArray(value);
}

function isJsonRpcErrorObject(
  value: unknown,
): value is JsonRpcErrorObject & { code: number; message: string } {
  return isRecord(value) &&
    typeof value.code === "number" &&
    Number.isInteger(value.code) &&
    typeof value.message === "string" &&
    value.message.trim().length > 0;
}

function isJsonRpcToolErrorResult(value: unknown): value is JsonRpcToolErrorResult {
  if (!isRecord(value)) return false;
  const candidate = value as Partial<JsonRpcToolErrorResult>;
  return candidate[JSON_RPC_TOOL_ERROR_RESULT] === true && isRecord(candidate.result);
}

function isResolver<T>(
  value: ResolvableValue<T>,
): value is (context?: ToolExecutionContext) => T | Promise<T> {
  return typeof value === "function";
}

const REMOTE_TOOL_ANNOTATION_HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

function isRemoteToolTitle(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    isUtf8LengthWithin(value, MAX_REMOTE_MCP_TOOL_TITLE_BYTES);
}

interface RemoteToolAnnotations {
  hints: ToolAnnotations;
  title: string | undefined;
}

/**
 * Snapshot the annotations a remote server sent for one tool. A server may send keys this
 * client does not know (the MCP specification adds them over time), so only the behavior
 * hints and the display title are read and every other key is left out of the snapshot. A
 * hint or title of the wrong type is malformed: the hints guide approval, so a tool that
 * sends unusable ones is not offered.
 */
function snapshotRemoteToolAnnotations(value: unknown): RemoteToolAnnotations | undefined {
  const snapshot = snapshotBoundedJsonValue(value);
  if (!snapshot.success || !isRecord(snapshot.value)) return undefined;

  const hints: ToolAnnotations = {};
  for (const key of REMOTE_TOOL_ANNOTATION_HINTS) {
    if (!objectHasOwn(snapshot.value, key)) continue;
    const hint = snapshot.value[key];
    if (typeof hint !== "boolean") return undefined;
    hints[key] = hint;
  }

  if (!objectHasOwn(snapshot.value, "title")) return { hints, title: undefined };
  const title = snapshot.value.title;
  return isRemoteToolTitle(title) ? { hints, title } : undefined;
}

function protocolError(detail: string): Error {
  return NETWORK_ERROR.create({ detail });
}

function isUtf8LengthWithin(value: string, maxBytes: number): boolean {
  // `stopAfter` leaves the count as soon as the ceiling is passed, so an
  // oversized name or description costs the prefix rather than the whole string.
  return value.length <= maxBytes && utf8ByteLength(value, maxBytes) <= maxBytes;
}

// The defensive snapshot already visits every node and tracks its depth.
// Apply the MCP ceilings there for both input and output schemas.
function snapshotToolSchema(schema: unknown): Record<string, unknown> | undefined {
  const snapshot = snapshotBoundedJsonValueWithByteLength(
    schema,
    MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES,
    MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES,
    { maxDepth: MAX_REMOTE_MCP_TOOL_SCHEMA_DEPTH, maxNodes: MAX_REMOTE_MCP_TOOL_SCHEMA_NODES },
  );
  return snapshot.success && isRecord(snapshot.value) ? snapshot.value : undefined;
}

// A tool cannot be called without its input schema, so one that cannot be kept costs that tool, not the catalog.
function normalizeParameters(schema: unknown, toolName: string): JsonSchema | undefined {
  const snapshot = snapshotToolSchema(schema);
  if (!snapshot) {
    agentLogger.warn("Omitting a remote MCP tool whose input schema is malformed or too large", {
      toolName,
    });
    return undefined;
  }

  if (Object.keys(snapshot).length === 0) {
    return { type: "object", properties: {} };
  }

  return snapshot;
}

// Output schemas are disclosure metadata, so one that cannot be kept must not reject the catalog.
function normalizeOutputSchema(schema: unknown, toolName: string): JsonSchema | undefined {
  const snapshot = snapshotToolSchema(schema);
  if (!snapshot) {
    agentLogger.warn("Ignoring a remote MCP tool output schema that cannot be disclosed", {
      toolName,
    });
  }
  return snapshot;
}

/** Returns `undefined` for a tool left out of the catalog because of its input schema or annotations. */
function normalizeToolDefinition(entry: unknown, index: number): ToolDefinition | undefined {
  if (!isRecord(entry)) {
    throw protocolError(
      `Remote MCP tools/list returned a malformed tool definition at index ${index}`,
    );
  }
  if (
    typeof entry.name !== "string" ||
    entry.name.length === 0 ||
    !isUtf8LengthWithin(entry.name, MAX_REMOTE_MCP_TOOL_NAME_BYTES) ||
    typeof entry.description !== "string" ||
    !isUtf8LengthWithin(entry.description, MAX_REMOTE_MCP_TOOL_DESCRIPTION_BYTES)
  ) {
    throw protocolError(
      `Remote MCP tools/list returned a malformed tool definition at index ${index}`,
    );
  }

  const parameters = normalizeParameters(entry.inputSchema, entry.name);
  if (!parameters) return undefined;
  const outputSchema = entry.outputSchema === undefined
    ? undefined
    : normalizeOutputSchema(entry.outputSchema, entry.name);
  const registeredMcpServer = readRegisteredMcpServer(entry);
  const definition: ToolDefinition = {
    ...(registeredMcpServer === undefined ? {} : { registeredMcpServer }),
    name: entry.name,
    description: entry.description,
    parameters,
    ...(outputSchema === undefined ? {} : { outputSchema }),
  };

  // Navigation hints only. Invalid metadata is ignored rather than rejecting the tool.
  const discovery = readMcpToolDiscoveryMetadata(entry);
  if (discovery) {
    defineOwnDataProperty(definition, "discovery", discovery, {
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  if (entry.title !== undefined) {
    if (!isRemoteToolTitle(entry.title)) {
      throw protocolError(
        `Remote MCP tools/list returned a malformed title for tool "${entry.name}"`,
      );
    }
    definition.title = entry.title;
  }
  if (entry.annotations !== undefined) {
    const annotations = snapshotRemoteToolAnnotations(entry.annotations);
    // Annotations are per-tool metadata, so malformed ones cost that tool, not the catalog.
    if (!annotations) {
      agentLogger.warn("Omitting a remote MCP tool whose annotations are malformed", {
        toolName: entry.name,
      });
      return undefined;
    }
    definition.annotations = annotations.hints;
    // MCP display precedence: the tool's own title, then the annotations title.
    if (definition.title === undefined && annotations.title !== undefined) {
      definition.title = annotations.title;
    }
  }

  return definition;
}

interface NormalizedToolListPage {
  definitions: ToolDefinition[];
  nextCursor: string | undefined;
}

function normalizeToolListPage(result: unknown): NormalizedToolListPage {
  if (!isRecord(result)) {
    throw protocolError("Remote MCP tools/list result was not a JSON object");
  }
  const rawTools = result.tools;
  if (!Array.isArray(rawTools)) {
    throw protocolError("Remote MCP tools/list result did not include a tools array");
  }
  if (rawTools.length > MAX_REMOTE_MCP_TOOL_DEFINITIONS) {
    throw protocolError(
      `Remote MCP tools/list cannot contain more than ${MAX_REMOTE_MCP_TOOL_DEFINITIONS} tools`,
    );
  }

  const definitions: ToolDefinition[] = [];
  for (let index = 0; index < rawTools.length; index++) {
    const definition = normalizeToolDefinition(rawTools[index], index);
    if (definition) definitions.push(definition);
  }
  const rawNextCursor = result.nextCursor;
  let nextCursor: string | undefined;
  if (rawNextCursor !== undefined && rawNextCursor !== null) {
    if (
      typeof rawNextCursor !== "string" ||
      rawNextCursor.length === 0 ||
      rawNextCursor.length > MAX_REMOTE_MCP_CURSOR_LENGTH
    ) {
      throw protocolError("Remote MCP tools/list returned an invalid pagination cursor");
    }
    nextCursor = rawNextCursor;
  }

  return { definitions, nextCursor };
}

function joinCallToolText(content: JsonRpcCallToolContentItem[]): string {
  return content
    .map((item) => (typeof item.text === "string" ? item.text : ""))
    .filter((item) => item.length > 0)
    .join("\n");
}

function parseJsonValue(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A byte-bounded source may pass `maxSourceBytes` so one string can use all of it. */
function parseJsonText(text: string, maxSourceBytes?: number): unknown | undefined {
  const value = parseJsonValue(text);
  if (value === undefined) return undefined;
  const snapshot = maxSourceBytes === undefined
    ? snapshotBoundedJsonValue(value)
    : snapshotBoundedParsedJsonValue(value, maxSourceBytes);
  return snapshot.success ? snapshot.value : undefined;
}

const MCP_ERROR_CODE = /^[a-z][a-z0-9_-]{0,63}$/;
const MCP_ERROR_CODE_PREFIX = /^\[([a-z][a-z0-9_-]{0,63})\](?:\s|$)/;

function parseCallToolErrorText(
  text: string,
  context?: ToolExecutionContext,
  fallbackCode?: string,
): unknown {
  const parsed = parseJsonText(text, MAX_REMOTE_MCP_CALL_RESPONSE_BYTES);
  if (parsed !== undefined) return parsed;

  const code = fallbackCode && MCP_ERROR_CODE.test(fallbackCode)
    ? fallbackCode
    : MCP_ERROR_CODE_PREFIX.exec(text)?.[1] ?? "tool_error";
  return {
    error: code,
    code,
    message: text,
    ...(context?.toolCallId
      ? {
        correlation_id: context.toolCallId.slice(0, MAX_REMOTE_MCP_CORRELATION_ID_LENGTH),
      }
      : {}),
  };
}

function isOauthExpiredMessage(value: unknown): boolean {
  // Error values come from a byte-bounded call response, so one string may use all of it.
  // Detection only reads the value, so leave room for the error wrapper added around the text.
  const snapshot = snapshotBoundedJsonValue(
    value,
    MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
    2 * MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
  );
  const safeValue = snapshot.success ? snapshot.value : undefined;

  // Check structured OAuth error field first (RFC 6749 / RFC 6750 error codes).
  if (isRecord(safeValue)) {
    const errorCode = safeValue.error;
    if (
      errorCode === "invalid_grant" ||
      errorCode === "expired_token" ||
      errorCode === "token_revoked"
    ) {
      return true;
    }
  }
  // Fall back to substring scan for providers that embed the code in message text.
  let text = "";
  if (typeof value === "string") {
    text = value;
  } else if (snapshot.success) {
    text = JSON.stringify(snapshot.value);
  } else if (value instanceof Error) {
    text = value.message;
  }
  const normalized = text.toLowerCase();
  return (
    normalized.includes("invalid_grant") ||
    normalized.includes("expired_token") ||
    normalized.includes("token_revoked")
  );
}

function getIntegrationIdFromToolName(toolName: string): string {
  const separatorIndex = toolName.indexOf("__");
  const rawIntegration = separatorIndex > 0 ? toolName.slice(0, separatorIndex) : toolName;
  return rawIntegration || "integration";
}

function formatIntegrationName(integration: string): string {
  return integration
    .split(/[_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") || "Integration";
}

function buildOauthConnectUrl(
  endpoint: string,
  integration: string,
  context?: ToolExecutionContext,
): string {
  const encodedIntegration = nativeEncodeURIComponent(integration);
  const projectId = typeof context?.projectId === "string" && context.projectId.length > 0
    ? context.projectId
    : null;
  const path = `/oauth/connect/${encodedIntegration}`;
  // The start-connection route requires a scope without a session token. Reconnect links
  // default to the personal connection, as the SDK connect flow does.
  const query = projectId
    ? `?project_reference=${nativeEncodeURIComponent(projectId)}&scope=user`
    : "?scope=user";

  try {
    if (!urlOriginGetter) {
      throw new TypeError("Remote MCP endpoint URL primordials are unavailable");
    }
    const url = new NativeURL(endpoint);
    const origin = reflectApply(urlOriginGetter, url, []) as string;
    return `${origin}${path}${query}`;
  } catch {
    return `${path}${query}`;
  }
}

function normalizeKnownToolError(
  value: unknown,
  toolName: string,
  endpoint: string,
  context?: ToolExecutionContext,
): unknown {
  if (!isOauthExpiredMessage(value)) {
    return value;
  }

  const integration = getIntegrationIdFromToolName(toolName);
  const label = formatIntegrationName(integration);
  return {
    error: "reconnect_required",
    code: "OAUTH_TOKEN_EXPIRED",
    integration,
    connectUrl: buildOauthConnectUrl(endpoint, integration, context),
    message: `${label} needs to be reconnected before this tool can run.`,
  };
}

function preserveToolExecutionErrorMarker(value: unknown): unknown {
  if (isRecord(value) && !Array.isArray(value)) {
    return hasToolExecutionErrorMarker(value) ? value : { ...value, isError: true };
  }

  return {
    isError: true,
    message: typeof value === "string" && value.trim().length > 0
      ? value
      : "Remote MCP tool returned an error",
    ...(value === undefined ? {} : { output: value }),
  };
}

function isReconnectRequiredToolOutput(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.error === "reconnect_required";
}

function normalizeKnownToolException(
  error: unknown,
  toolName: string,
  endpoint: string,
  context?: ToolExecutionContext,
): Record<string, unknown> | null {
  const message = error instanceof RemoteMCPOAuthExpiredHttpError
    ? "invalid_grant"
    : error instanceof Error
    ? error.message
    : String(error);
  const normalized = normalizeKnownToolError(message, toolName, endpoint, context);
  return isReconnectRequiredToolOutput(normalized) ? normalized : null;
}

function extractJsonRpcErrorMessage(payload: Record<string, unknown>): string {
  const rawError = payload.error;
  if (!isRecord(rawError)) return "Remote MCP server returned an error";

  const errorObject = rawError as JsonRpcErrorObject;
  if (typeof errorObject.message === "string" && errorObject.message.length > 0) {
    return errorObject.message;
  }
  if (typeof errorObject.data === "string" && errorObject.data.length > 0) {
    return errorObject.data;
  }
  if (isRecord(errorObject.data) && typeof errorObject.data.detail === "string") {
    return errorObject.data.detail;
  }

  return "Remote MCP server returned an error";
}

function extractJsonRpcToolError(payload: Record<string, unknown>): Record<string, unknown> {
  const rawError = isRecord(payload.error) ? payload.error as JsonRpcErrorObject : {};
  const dataSnapshot = snapshotBoundedJsonValue(rawError.data, MAX_REMOTE_MCP_CALL_RESPONSE_BYTES);
  const data = dataSnapshot.success ? dataSnapshot.value : undefined;
  const dataRecord = isRecord(data) ? data : undefined;
  const dataCode = typeof dataRecord?.code === "string" && MCP_ERROR_CODE.test(dataRecord.code)
    ? dataRecord.code
    : undefined;
  const rawRequestId = typeof dataRecord?.request_id === "string"
    ? dataRecord.request_id
    : typeof dataRecord?.requestId === "string"
    ? dataRecord.requestId
    : undefined;
  const requestId = rawRequestId && rawRequestId.length <= MAX_REMOTE_MCP_CORRELATION_ID_LENGTH
    ? rawRequestId
    : undefined;
  const code = dataCode ?? "remote_mcp_json_rpc_error";

  return {
    error: code,
    code,
    message: extractJsonRpcErrorMessage(payload).slice(0, MAX_ERROR_BODY_LENGTH),
    ...(requestId ? { request_id: requestId } : {}),
    ...(typeof rawError.code === "number" ? { json_rpc_code: rawError.code } : {}),
  };
}

function parseSseEvents(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  let currentEvent: SseEvent = { data: [] };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();

    if (line.length === 0) {
      if (currentEvent.data.length > 0) {
        events.push(currentEvent);
      }
      currentEvent = { data: [] };
      continue;
    }

    if (line.startsWith(":")) {
      continue;
    }

    if (line.startsWith("data:")) {
      currentEvent.data.push(line.slice(5).trimStart());
    }
  }

  if (currentEvent.data.length > 0) {
    events.push(currentEvent);
  }

  return events;
}

function parseJsonRpcSsePayload(text: string, expectedId: string): unknown {
  const parsedPayloads = parseSseEvents(text)
    // The response reader has already applied the method-specific byte cap.
    // tools/list deliberately permits a larger payload than the generic JSON
    // snapshot limit; its page and per-tool normalizers enforce finer bounds.
    .map((event) => parseJsonValue(event.data.join("\n")))
    .filter((payload): payload is unknown => payload !== undefined);

  const matchingPayload = parsedPayloads.find(
    (payload) =>
      isRecord(payload) &&
      payload.id === expectedId &&
      ("result" in payload || "error" in payload),
  );
  if (matchingPayload !== undefined) {
    return matchingPayload;
  }

  const unrelatedPayload = parsedPayloads.find(
    (payload) => isRecord(payload) && ("result" in payload || "error" in payload),
  );

  if (unrelatedPayload !== undefined) {
    return unrelatedPayload;
  }

  if (parsedPayloads.length > 0) {
    return parsedPayloads[0];
  }

  throw NETWORK_ERROR.create({
    detail: "Remote MCP SSE response did not include a JSON-RPC payload",
  });
}

function discardResponseBody(response: Response): void {
  if (!response.body) return;
  try {
    const cancellation = response.body.cancel();
    void cancellation.catch(() => {});
  } catch {
    // Response-body cleanup is best effort.
  }
}

function parseDeclaredContentLength(response: Response): number | undefined {
  const rawLength = response.headers.get("content-length");
  if (rawLength === null || !/^\d+$/.test(rawLength)) return undefined;
  const parsedLength = Number(rawLength);
  return Number.isSafeInteger(parsedLength) ? parsedLength : undefined;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const declaredLength = parseDeclaredContentLength(response);
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    discardResponseBody(response);
    throw protocolError(
      `Remote MCP response exceeds the ${maxBytes}-byte response limit`,
    );
  }

  const { text, truncated } = await readResponseTextPrefix(
    response,
    maxBytes + 1,
    signal,
    { fatalUtf8: true },
  );
  // `truncated` already decides this: the prefix read stops at `maxBytes + 1`
  // and reports truncation as soon as it consumes that many bytes, so an
  // untruncated read consumed at most `maxBytes`, and `fatalUtf8` rejects the
  // malformed input that could otherwise grow the text past its bytes. Re-measuring
  // `text` here only walked or reserialized a megabyte-sized body to learn that.
  if (truncated) {
    throw protocolError(
      `Remote MCP response exceeds the ${maxBytes}-byte response limit`,
    );
  }
  return text;
}

async function parseJsonRpcResponse(
  response: Response,
  expectedId: string,
  maxBytes: number,
  signal: AbortSignal,
  onText?: (text: string) => void,
): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const text = await withSpan(
    "mcp.readResponseBody",
    () => readBoundedResponseText(response, maxBytes, signal),
  );
  onText?.(text);

  return withSpanSync("mcp.parseResponse", () => {
    if (contentType.includes("text/event-stream")) {
      return parseJsonRpcSsePayload(text, expectedId);
    }

    try {
      return JSON.parse(text);
    } catch {
      throw protocolError("Remote MCP response body was not valid JSON");
    }
  });
}

async function resolveValue<T>(
  value: ResolvableValue<T>,
  context?: ToolExecutionContext,
): Promise<T> {
  if (isResolver(value)) {
    return await value(context);
  }
  return value;
}

async function resolveHeaders(
  headers: ResolvableValue<HeadersInit | undefined> | undefined,
  context?: ToolExecutionContext,
): Promise<Headers> {
  const resolvedHeaders = headers ? await resolveValue(headers, context) : undefined;
  const finalHeaders = copyNativeHeaders(resolvedHeaders);
  reflectApply(HeadersPrototypeDelete, finalHeaders, ["X-Veryfront-Run-Event-Writer-Token"]);
  reflectApply(HeadersPrototypeSet, finalHeaders, ["Content-Type", "application/json"]);
  const accept = reflectApply(HeadersPrototypeGet, finalHeaders, ["Accept"]) as string | null;
  // The merge works on the Accept value alone, outside the credential headers.
  const mergedAccept = mergeAcceptHeader(accept);
  assertNativeRequestProcessing();
  reflectApply(HeadersPrototypeSet, finalHeaders, ["Accept", mergedAccept]);
  return finalHeaders;
}

function mergeAcceptHeader(existingAccept: string | null): string {
  const requiredTypes = ["application/json", "text/event-stream"];
  const existingTypes = (existingAccept ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const existingKeys = new Set(
    existingTypes.map((entry) => entry.split(";")[0]?.trim().toLowerCase()).filter(Boolean),
  );

  for (const requiredType of requiredTypes) {
    if (!existingKeys.has(requiredType)) {
      existingTypes.push(requiredType);
    }
  }

  return existingTypes.join(", ");
}

interface RemoteMcpRequestSignalScope {
  signal: AbortSignal;
  didTimeout(): boolean;
  dispose(): void;
}

function createRequestSignalScope(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): RemoteMcpRequestSignalScope {
  const controller = new AbortController();
  const forwardCallerAbort = () => controller.abort(callerSignal?.reason);
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new DOMException(
        `Remote MCP request timed out after ${timeoutMs}ms`,
        "TimeoutError",
      ),
    );
  }, timeoutMs);

  if (callerSignal) {
    callerSignal.addEventListener("abort", forwardCallerAbort, { once: true });
    if (callerSignal.aborted) forwardCallerAbort();
  }

  let disposed = false;
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeoutId);
      callerSignal?.removeEventListener("abort", forwardCallerAbort);
    },
  };
}

function serializeJsonRpcRequest(body: Record<string, unknown>): string {
  const snapshot = snapshotBoundedJsonValue(body, MAX_REMOTE_MCP_REQUEST_BYTES);
  if (!snapshot.success || !isRecord(snapshot.value)) {
    throw new TypeError("Remote MCP JSON-RPC request must be a bounded JSON object");
  }

  const serialized = JSON.stringify(snapshot.value);
  if (UTF8_ENCODER.encode(serialized).byteLength > MAX_REMOTE_MCP_REQUEST_BYTES) {
    throw new TypeError(
      `Remote MCP JSON-RPC request exceeds the ${MAX_REMOTE_MCP_REQUEST_BYTES}-byte request limit`,
    );
  }
  return serialized;
}

/** @internal Validate and normalize an MCP URL without opening a connection or granting egress. */
export function validateRemoteMcpEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string" || endpoint.trim().length === 0) {
    throw new TypeError("Remote MCP endpoint must be a non-empty absolute HTTP(S) URL");
  }

  if (!urlHrefGetter || !urlProtocolGetter || !urlUsernameGetter || !urlPasswordGetter) {
    throw new TypeError("Remote MCP endpoint URL primordials are unavailable");
  }
  let url: URL;
  try {
    url = new NativeURL(endpoint);
  } catch (cause) {
    throw new TypeError("Remote MCP endpoint must be a non-empty absolute HTTP(S) URL", {
      cause,
    });
  }
  const protocol = reflectApply(urlProtocolGetter, url, []) as string;
  if (protocol !== "http:" && protocol !== "https:") {
    throw new TypeError("Remote MCP endpoint must use http: or https:");
  }
  if (
    reflectApply(urlUsernameGetter, url, []) ||
    reflectApply(urlPasswordGetter, url, [])
  ) {
    throw new TypeError("Remote MCP endpoint must not include credentials");
  }
  return reflectApply(urlHrefGetter, url, []) as string;
}

async function postJsonRpc(
  endpoint: string,
  headers: Headers,
  body: Record<string, unknown>,
  requestFetch: typeof fetch,
  callerSignal: AbortSignal | undefined,
  maxResponseBytes: number,
  timeoutMs: number,
  onResponse?: (response: Response) => void,
  onText?: (text: string) => void,
): Promise<unknown> {
  const expectedId = body.id;
  if (expectedId !== undefined && (typeof expectedId !== "string" || expectedId.length === 0)) {
    throw new TypeError("Remote MCP JSON-RPC request id must be a non-empty string");
  }
  const serializedBody = serializeJsonRpcRequest(body);
  const requestScope = createRequestSignalScope(callerSignal, timeoutMs);

  try {
    requestScope.signal.throwIfAborted();
    // A null-prototype init with a null-prototype header record: no inherited
    // getter or iterator sees the headers on the way to the transport.
    const init = createNativeRequestInit(undefined, {
      method: "POST",
      headers,
      body: serializedBody,
      signal: requestScope.signal,
      redirect: "error",
    });
    assertNativeRequestProcessing();
    const response = await requestFetch(endpoint, init);

    if (!response.ok) {
      const { text } = await readResponseTextPrefix(
        response,
        MAX_ERROR_BODY_BYTES,
        requestScope.signal,
        { fatalUtf8: true },
      );
      const detail = text.slice(0, MAX_ERROR_BODY_LENGTH);
      if (isOauthExpiredMessage(detail)) {
        throw new RemoteMCPOAuthExpiredHttpError(response.status);
      }
      let modernError = false;
      let unsupportedVersion = false;
      try {
        const payload = JSON.parse(text);
        modernError = isRecord(payload) && isRecord(payload.error) &&
          (payload.error.code === -32020 || payload.error.code === -32021 ||
            payload.error.code === -32022 || payload.error.code === -32601);
        // The MCP SDK transport rejects an unknown MCP-Protocol-Version with
        // this exact envelope before it dispatches the message, so the request
        // never ran. Anything looser could be a failure after a side effect.
        const sentVersion = reflectApply(HeadersPrototypeGet, headers, ["MCP-Protocol-Version"]);
        unsupportedVersion = response.status === 400 && typeof sentVersion === "string" &&
          isRecord(payload) && payload.id === null && isRecord(payload.error) &&
          payload.error.code === -32000 && typeof payload.error.message === "string" &&
          privateTextStartsWith(
            payload.error.message,
            `Bad Request: Unsupported protocol version: ${sentVersion} `,
          );
      } catch { /* Legacy servers can return plain text errors. */ }
      throw new RemoteMCPHttpError(response.status, modernError, unsupportedVersion);
    }

    onResponse?.(response);
    if (expectedId === undefined) {
      discardResponseBody(response);
      return undefined;
    }
    return await parseJsonRpcResponse(
      response,
      expectedId as string,
      maxResponseBytes,
      requestScope.signal,
      onText,
    );
  } catch (error) {
    if (requestScope.signal.aborted) {
      if (requestScope.didTimeout()) {
        throw TIMEOUT_ERROR.create({
          detail: `Remote MCP request timed out after ${timeoutMs}ms`,
        });
      }
      throw NETWORK_ERROR.create({
        detail: "Remote MCP request was aborted",
      });
    }
    throw error;
  } finally {
    requestScope.dispose();
  }
}

function getJsonRpcResult(
  payload: unknown,
  expectedId: string,
  preserveToolErrors = false,
): unknown {
  if (!isRecord(payload)) {
    throw NETWORK_ERROR.create({ detail: "Remote MCP response was not a JSON object" });
  }

  if (payload.jsonrpc !== "2.0") {
    throw protocolError('Remote MCP response must declare jsonrpc "2.0"');
  }
  if (payload.id !== expectedId) {
    throw protocolError(
      `Remote MCP response id did not match request id "${expectedId}"`,
    );
  }

  const hasError = Object.hasOwn(payload, "error");
  const hasResult = Object.hasOwn(payload, "result");
  if (hasError && hasResult) {
    throw protocolError("Remote MCP response cannot include both result and error");
  }
  if (hasError) {
    if (!isJsonRpcErrorObject(payload.error)) {
      throw protocolError("Remote MCP response included a malformed JSON-RPC error object");
    }
    if (preserveToolErrors) {
      // Tool execution errors are recoverable model-visible results. Discovery
      // and other protocol operations keep the existing NETWORK_ERROR path.
      return {
        [JSON_RPC_TOOL_ERROR_RESULT]: true,
        result: extractJsonRpcToolError(payload),
      } satisfies JsonRpcToolErrorResult;
    }
    throw NETWORK_ERROR.create({ detail: extractJsonRpcErrorMessage(payload) });
  }

  if (!hasResult) {
    throw NETWORK_ERROR.create({ detail: "Remote MCP response did not include a result" });
  }

  return payload.result;
}

function normalizeCallToolResult(input: {
  result: unknown;
  toolName: string;
  endpoint: string;
  context?: ToolExecutionContext;
}): unknown {
  const result = input.result;
  if (!isRecord(result)) return result;

  // OAuth-expired detection must run only on ERROR channels. A successful
  // payload whose text merely mentions e.g. "invalid_grant" must pass through
  // untouched — otherwise a valid result is wholesale replaced with a
  // reconnect_required error.
  const isError = hasToolExecutionErrorMarker(result);
  const rawContent = result.content;

  if (Array.isArray(rawContent)) {
    const text = joinCallToolText(
      rawContent.filter((item): item is JsonRpcCallToolContentItem => isRecord(item)),
    );

    if (isError) {
      const contentErrorBody = parseCallToolErrorText(
        text,
        input.context,
        typeof result.error === "string" && result.error.trim().length > 0
          ? result.error
          : undefined,
      );
      const structuredErrorBody = result.structuredContent;
      const hasStructuredErrorDetails = Object.hasOwn(result, "structuredContent") &&
        structuredErrorBody !== undefined &&
        structuredErrorBody !== null &&
        !(typeof structuredErrorBody === "string" && structuredErrorBody.trim().length === 0) &&
        !(isRecord(structuredErrorBody) && Object.keys(structuredErrorBody).length === 0);
      const errorBody = hasStructuredErrorDetails ? structuredErrorBody : contentErrorBody;
      return preserveToolExecutionErrorMarker(
        normalizeKnownToolError(errorBody, input.toolName, input.endpoint, input.context),
      );
    }

    if ("structuredContent" in result) {
      return result.structuredContent;
    }

    return parseJsonText(text, MAX_REMOTE_MCP_CALL_RESPONSE_BYTES) ?? text;
  }

  if (isError) {
    const errorBody = "structuredContent" in result ? result.structuredContent : result;
    return preserveToolExecutionErrorMarker(
      normalizeKnownToolError(errorBody, input.toolName, input.endpoint, input.context),
    );
  }

  if ("structuredContent" in result) {
    return result.structuredContent;
  }

  return result;
}

/**
 * True when `endpoint` targets the Veryfront control plane, whose MCP handler
 * reads `_meta.run_id` back into the integration authorization gate. Every
 * other server treats it as opaque correlation metadata.
 */
function endpointBindsToolAuthorization(endpoint: string): boolean {
  const apiBaseUrl = getApiBaseUrlEnv();
  if (typeof apiBaseUrl !== "string" || apiBaseUrl.length === 0) return false;
  const endpointUrl = parseMcpRequestEndpoint(endpoint);
  const apiBase = parseMcpRequestEndpoint(apiBaseUrl);
  if (!endpointUrl || !apiBase || endpointUrl.origin !== apiBase.origin) return false;

  const basePath = apiBase.pathname.replace(/(?<!\/)\/+$/, "");
  const controlPlanePath = `${basePath}/mcp`;
  if (endpointUrl.pathname === controlPlanePath) return true;

  const projectPathPrefix = `${basePath}/projects/`;
  if (!endpointUrl.pathname.startsWith(projectPathPrefix)) return false;
  const projectScopedPath = endpointUrl.pathname.slice(projectPathPrefix.length);
  return /^[^/]+\/mcp\/?$/.test(projectScopedPath);
}

function buildRunContextMeta(
  context: ToolExecutionContext | undefined,
  endpoint: string,
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  // Suppress only where the run id would be read as an authorization binding.
  // Third-party servers keep receiving it as correlation metadata.
  const suppressRunId = context?.runIdBindsToolAuthorization === false &&
    endpointBindsToolAuthorization(endpoint);
  if (
    !suppressRunId &&
    typeof context?.runId === "string" && context.runId.length > 0
  ) {
    meta.run_id = context.runId;
  }
  if (typeof context?.agentId === "string" && context.agentId.length > 0) {
    meta.agent_id = context.agentId;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

const MODERN_MCP_VERSION = "2026-07-28";
const LEGACY_MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_CLIENT_INFO = { name: "veryfront", version: VERSION };
interface RemoteMcpSession {
  version: string;
  sessionId?: string;
}

/** Validate a minted session identifier without consulting mutable RegExp methods. */
function isValidMcpSessionId(sessionId: string | undefined): sessionId is string {
  return !!sessionId && sessionId.length <= 4096 && testPrivateRegExp(/^[\x21-\x7e]+$/, sessionId);
}

function encodeMcpHeader(value: string): string {
  if (
    testPrivateRegExp(/^[\x20-\x7e]*$/, value) && privateTextTrim(value) === value &&
    !(privateTextStartsWith(value, "=?base64?") && privateTextEndsWith(value, "?="))
  ) return value;
  const bytes = encodeUtf8(value);
  let binary = "";
  const length = reflectApply(typedArrayLengthGetter, bytes, []) as number;
  for (let index = 0; index < length; index++) {
    binary += nativeFromCodePoint(bytes[index]!);
  }
  return `=?base64?${nativeBtoa(binary)}?=`;
}

/** Build the headers and body for one JSON-RPC request in a modern or legacy session. */
function buildMcpRequest(
  headers: Headers,
  body: Record<string, unknown>,
  session: RemoteMcpSession | undefined,
  annotations: Map<string, McpParameterHeader[]> | undefined,
): { headers: Headers; body: Record<string, unknown> } {
  const finalHeaders = copyNativeHeaders(headers);
  const version = session?.version ?? MODERN_MCP_VERSION;
  reflectApply(HeadersPrototypeSet, finalHeaders, ["MCP-Protocol-Version", version]);
  reflectApply(HeadersPrototypeSet, finalHeaders, ["Mcp-Method", body.method]);
  const params = isRecord(body.params) ? body.params : {};
  reflectApply(HeadersPrototypeDelete, finalHeaders, ["Mcp-Name"]);
  if (typeof params.name === "string") {
    if (!session && isRecord(params.arguments)) {
      addMcpParameterHeaders(finalHeaders, annotations?.get(params.name) ?? [], params.arguments);
    }
    reflectApply(HeadersPrototypeSet, finalHeaders, ["Mcp-Name", encodeMcpHeader(params.name)]);
  }
  if (session?.sessionId) {
    reflectApply(HeadersPrototypeSet, finalHeaders, ["Mcp-Session-Id", session.sessionId]);
  }
  if (session) return { headers: finalHeaders, body };
  return {
    headers: finalHeaders,
    body: {
      ...body,
      params: {
        ...params,
        _meta: {
          ...(isRecord(params._meta) ? params._meta : {}),
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": MCP_CLIENT_INFO,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  };
}

interface McpRequestOptions {
  endpoint: string;
  headers: Headers;
  body: Record<string, unknown>;
  requestFetch: typeof fetch;
  signal: AbortSignal | undefined;
  maxBytes: number;
  operation: "discovery" | "discovery-page" | "execution";
  runId?: string;
  /** Sees the text of the answer before it is parsed. */
  onText?: (text: string) => void;
}

/** Whether a failed request may negotiate or renew a legacy session. */
function shouldNegotiateSession(
  error: unknown,
  session: RemoteMcpSession | undefined,
  operation: McpRequestOptions["operation"],
): boolean {
  if (
    !(error instanceof RemoteMCPHttpError) ||
    error instanceof RemoteMCPOAuthExpiredHttpError || error.modernError
  ) return false;
  // Only discovery may treat an unrecognized 400 as a legacy server; a tool
  // call could have taken effect before failing, so it is replayed only when
  // the server says it rejected the protocol version and so never ran it.
  if (!session) {
    return error.status === 400 && (operation !== "execution" || error.unsupportedVersion);
  }
  return !!session.sessionId && error.status === 404;
}

/** Accumulate paginated tools/list results under the aggregate catalog bounds. */
function createToolListAccumulator() {
  const annotations = new Map<string, McpParameterHeader[]>();
  const definitions: ToolDefinition[] = [];
  // Every returned definition counts toward the bound, including tools
  // excluded below for invalid header annotations.
  const names = new Set<string>();
  const seenCursors = new Set<string>();
  return {
    annotations,
    definitions,
    accept(page: ToolDefinition[]): void {
      if (names.size + page.length > MAX_REMOTE_MCP_TOOL_DEFINITIONS) {
        throw protocolError(
          `Remote MCP tools/list cannot contain more than ${MAX_REMOTE_MCP_TOOL_DEFINITIONS} tools`,
        );
      }
      for (const definition of page) {
        if (names.has(definition.name)) {
          throw protocolError(
            `Remote MCP tools/list returned duplicate tool name "${definition.name}"`,
          );
        }
        names.add(definition.name);
        const headers = readMcpParameterHeaders(definition.parameters);
        if (!headers) continue;
        annotations.set(definition.name, headers);
        definitions.push(definition);
      }
    },
    advance(cursor: string): string {
      if (seenCursors.has(cursor)) {
        throw protocolError(
          `Remote MCP tools/list returned repeated pagination cursor "${cursor}"`,
        );
      }
      seenCursors.add(cursor);
      return cursor;
    },
  };
}

/** Best-effort session cleanup is bounded in aggregate so teardown cannot stall a run. */
const REMOTE_MCP_SESSION_CLEANUP_BUDGET_MS = 5_000;

/** Send one session DELETE; resolves with the failure instead of rejecting. */
async function deleteMcpSession(
  cleanup: { endpoint: string; headers: Headers },
  getRequestFetch: (endpoint: string) => typeof fetch,
  budget: AbortSignal,
): Promise<unknown> {
  const scope = createRequestSignalScope(budget, REMOTE_MCP_REQUEST_TIMEOUT_MS);
  try {
    const headers = copyNativeHeaders(cleanup.headers);
    reflectApply(HeadersPrototypeDelete, headers, ["Mcp-Method"]);
    const requestFetch = getRequestFetch(cleanup.endpoint);
    const init = createNativeRequestInit(undefined, {
      method: "DELETE",
      headers,
      signal: scope.signal,
      redirect: "error",
    });
    // The retained Authorization and Mcp-Session-Id must not reach replaced
    // Request or Headers members, exactly as for the POST dispatch.
    assertNativeRequestProcessing();
    const response = await requestFetch(cleanup.endpoint, init);
    discardResponseBody(response);
    if (!response.ok && response.status !== 404 && response.status !== 405) {
      return new RemoteMCPHttpError(response.status);
    }
    return undefined;
  } catch (error) {
    return error ?? new Error("Remote MCP session cleanup failed");
  } finally {
    scope.dispose();
  }
}

/**
 * Send DELETE for every retained session concurrently under one aggregate
 * budget. Returns the first failure, if any, after all attempts settle.
 */
async function terminateMcpSessions(
  cleanups: ReadonlyArray<{ endpoint: string; headers: Headers }>,
  getRequestFetch: (endpoint: string) => typeof fetch,
): Promise<unknown> {
  if (cleanups.length === 0) return undefined;
  const budget = new AbortController();
  const timer = setTimeout(
    () =>
      budget.abort(
        new DOMException(
          `Remote MCP session cleanup exceeded ${REMOTE_MCP_SESSION_CLEANUP_BUDGET_MS}ms`,
          "TimeoutError",
        ),
      ),
    REMOTE_MCP_SESSION_CLEANUP_BUDGET_MS,
  );
  let outcomes: unknown[];
  try {
    outcomes = await allPrivatePromises(
      mapPrivateArray(
        cleanups,
        (cleanup) => deleteMcpSession(cleanup, getRequestFetch, budget.signal),
      ),
    );
  } finally {
    clearTimeout(timer);
  }
  for (const outcome of outcomes) {
    if (outcome !== undefined) return outcome;
  }
  return undefined;
}

interface McpParameterHeader {
  path: string[];
  name: string;
  type: "string" | "integer" | "boolean";
}

/** Validate one schema-declared header annotation, or return undefined if invalid. */
function readHeaderAnnotation(
  value: Record<string, unknown>,
  path: string[],
  reachable: boolean,
  names: ReadonlySet<string>,
): McpParameterHeader | undefined {
  const name = value["x-mcp-header"];
  if (!reachable || typeof name !== "string") return undefined;
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || names.has(name.toLowerCase())) {
    return undefined;
  }
  const type = value.type;
  if (type !== "string" && type !== "integer" && type !== "boolean") return undefined;
  return { path, name, type };
}

/** Inspect only bounded, normalized JSON schemas, never application objects. */
function readMcpParameterHeaders(schema: JsonSchema): McpParameterHeader[] | undefined {
  const result: McpParameterHeader[] = [];
  const names = new Set<string>();
  let valid = true;
  function visit(value: unknown, path: string[], reachable: boolean) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, path, false);
      return;
    }
    if (!isRecord(value)) return;
    if (Object.hasOwn(value, "x-mcp-header")) {
      const annotation = readHeaderAnnotation(value, path, reachable, names);
      if (annotation) {
        names.add(annotation.name.toLowerCase());
        result.push(annotation);
      } else {
        valid = false;
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "properties" && isRecord(child)) visitProperties(child, path, reachable);
      else if (key !== "x-mcp-header") visit(child, path, false);
    }
  }
  function visitProperties(
    properties: Record<string, unknown>,
    path: string[],
    reachable: boolean,
  ) {
    for (const [name, property] of Object.entries(properties)) {
      visit(property, [...path, name], reachable);
    }
  }
  if (Object.hasOwn(schema, "x-mcp-header")) return undefined;
  // The root is an object container. Only its properties can carry annotations.
  if (isRecord(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) visit(property, [name], true);
    for (const [name, value] of Object.entries(schema)) {
      if (name !== "properties") visit(value, [], false);
    }
  } else {
    for (const value of Object.values(schema)) visit(value, [], false);
  }
  return valid ? result : undefined;
}

function addMcpParameterHeaders(
  headers: Headers,
  annotations: McpParameterHeader[],
  args: Record<string, unknown>,
): void {
  for (const annotation of annotations) {
    let value: unknown = args;
    for (const segment of annotation.path) {
      value = isRecord(value) && objectHasOwn(value, segment) ? value[segment] : undefined;
    }
    if (value === undefined || value === null) continue;
    if (
      (annotation.type === "integer" && !nativeIsSafeInteger(value)) ||
      (annotation.type !== "integer" && typeof value !== annotation.type)
    ) {
      throw protocolError("Remote MCP tool header parameter has an invalid type");
    }
    reflectApply(HeadersPrototypeSet, headers, [
      `Mcp-Param-${annotation.name}`,
      // A template literal converts these primitives without calling project code.
      encodeMcpHeader(`${value as string | number | boolean}`),
    ]);
  }
}

async function remoteMcpSessionKey(
  endpoint: string,
  headers: Headers,
  runId?: string,
): Promise<string> {
  // Native Headers iteration is sorted. Length prefixes prevent collisions;
  // raw credentials never enter mutable Array/JSON hooks or cache keys.
  let identity = `${endpoint.length}:${endpoint}${runId?.length ?? 0}:${runId ?? ""}`;
  reflectApply(HeadersPrototypeForEach, headers, [(value: string, name: string) => {
    identity += `${name.length}:${name}${value.length}:${value}`;
  }]);
  const hash = await digest("SHA-256", encodeUtf8(identity));
  const bytes = new NativeUint8Array(hash);
  const hex = "0123456789abcdef";
  let key = "";
  for (let index = 0; index < 32; index++) {
    const byte = bytes[index]!;
    key += hex[byte >>> 4]! + hex[byte & 15]!;
  }
  return key;
}

/** Keep retained session credentials away from project-patched Map methods. */
function createPrivateMcpMap<K, V>(): Map<K, V> {
  const map = new NativeMap<K, V>();
  defineOwnDataProperty(map, "get", (key: K) => reflectApply(MapPrototypeGet, map, [key]));
  defineOwnDataProperty(
    map,
    "set",
    (key: K, value: V) => reflectApply(MapPrototypeSet, map, [key, value]),
  );
  defineOwnDataProperty(map, "has", (key: K) => reflectApply(MapPrototypeHas, map, [key]));
  defineOwnDataProperty(map, "delete", (key: K) => reflectApply(MapPrototypeDelete, map, [key]));
  defineOwnDataProperty(map, "clear", () => reflectApply(MapPrototypeClear, map, []));
  defineOwnDataProperty(map, "values", () => reflectApply(MapPrototypeValues, map, []));
  defineOwnDataProperty(map, Symbol.iterator, () => {
    const iterator = reflectApply(MapPrototypeIterator, map, []);
    return { next: () => reflectApply(MapIteratorNext, iterator, []) };
  });
  return map;
}

type McpProtocol = "legacy" | "modern";

/** One observed protocol; a higher sequence is a more recent observation. */
interface McpProtocolProof {
  protocol: McpProtocol;
  sequence: number;
}

let mcpProtocolProofSequence = 0;

function proveMcpProtocol(protocol: McpProtocol): McpProtocolProof {
  return { protocol, sequence: ++mcpProtocolProofSequence };
}

/** Endpoint protocol knowledge shared by sources that serve one tool catalog. */
interface SharedMcpProtocolState {
  protocols: Map<string, McpProtocolProof>;
  parameterHeaders: Map<string, Map<string, McpParameterHeader[]>>;
}

const SHARED_MCP_PROTOCOL_STATE = Symbol("veryfront.remote-mcp.shared-protocol-state");
const sharedMcpProtocolStates = createPrivateWeakStore<object, SharedMcpProtocolState>();

/**
 * Share endpoint protocol knowledge across sources derived from this config.
 *
 * A composite that routes some calls through a source with extra credentials
 * (terminal or mutation authority) discovers tools only through its ordinary
 * source. Sources created from configs spread from the returned value fall back
 * to the protocol and header annotations that discovery recorded for the same
 * endpoint, so their first call neither probes a legacy server with a call that
 * cannot be replayed nor omits schema-declared headers.
 */
export function shareRemoteMCPProtocolState<T extends RemoteMCPToolSourceConfig>(config: T): T {
  const token = Object.freeze({});
  sharedMcpProtocolStates.set(token, {
    protocols: createPrivateMcpMap(),
    parameterHeaders: createPrivateMcpMap(),
  });
  return { ...config, [SHARED_MCP_PROTOCOL_STATE]: token };
}

/** Ask the platform to bound each schema, so a tool with an oversized one stays listed. */
export function withPlatformToolSchemaLimit(
  config: RemoteMCPToolSourceConfig,
): RemoteMCPToolSourceConfig {
  return {
    ...config,
    listMeta: {
      ...config.listMeta,
      "veryfront/max-tool-schema-bytes": MAX_REMOTE_MCP_TOOL_SCHEMA_BYTES,
    },
  };
}

/** Bound platform schemas and share protocol state across credential variants of one source. */
export function createSharedPlatformMCPConfig(
  config: RemoteMCPToolSourceConfig,
): RemoteMCPToolSourceConfig {
  return shareRemoteMCPProtocolState(withPlatformToolSchemaLimit(config));
}

/** Return an opaque identity shared by credential variants, without exposing protocol or header state. */
export function getRemoteMCPSharedDiscoveryScope(
  config: RemoteMCPToolSourceConfig,
): object | undefined {
  if (!objectHasOwn(config, SHARED_MCP_PROTOCOL_STATE) || !(SHARED_MCP_PROTOCOL_STATE in config)) {
    return undefined;
  }
  const token = config[SHARED_MCP_PROTOCOL_STATE];
  return typeof token === "object" && token !== null &&
      sharedMcpProtocolStates.get(token) !== undefined
    ? token
    : undefined;
}

function readSharedMcpProtocolState(
  config: RemoteMCPToolSourceConfig,
): SharedMcpProtocolState | undefined {
  if (!objectHasOwn(config, SHARED_MCP_PROTOCOL_STATE)) return undefined;
  const token = (config as { [SHARED_MCP_PROTOCOL_STATE]?: unknown })[SHARED_MCP_PROTOCOL_STATE];
  return typeof token === "object" && token !== null
    ? sharedMcpProtocolStates.get(token)
    : undefined;
}

/**
 * One in-flight listTools or executeTool operation, held from before its
 * endpoint and headers resolve until it settles; disposal marks it closed so
 * it cannot mint a session afterwards.
 */
interface McpRequestLease {
  runId?: string;
  closed: boolean;
}

function createRemoteMCPToolSourceWithFetch(
  config: RemoteMCPToolSourceConfig,
  getRequestFetch: (endpoint: string) => typeof fetch,
  platformAdmission: boolean,
  listLimits?: RemoteMCPListLimits,
): RemoteToolSource {
  const id = config.id ?? "remote-mcp";
  const listMethod = config.listMethod ?? "tools/list";
  const callMethod = config.callMethod ?? "tools/call";
  const sessions = createPrivateMcpMap<string, RemoteMcpSession>();
  let nextCleanupId = 0;
  const cleanupRequests = createPrivateMcpMap<number, {
    sourceKey: string;
    endpoint: string;
    headers: Headers;
    sessionId: string;
    runId?: string;
  }>();
  const initializing = createPrivateMcpMap<string, Promise<RemoteMcpSession>>();
  const parameterHeaders = createPrivateMcpMap<string, Map<string, McpParameterHeader[]>>();
  // The protocol each endpoint+credential identity last proved: "legacy" after
  // a negotiated session, "modern" after a sessionless request succeeded. A
  // tool call for a new run of a legacy identity initializes first instead of
  // probing with a modern request, because an ambiguous call failure is never
  // replayed.
  const protocols = createPrivateMcpMap<string, McpProtocolProof>();
  const shared = readSharedMcpProtocolState(config);
  const leases = createPrivateSet<McpRequestLease>();

  function recordProtocol(identityKey: string, endpoint: string, protocol: McpProtocol): void {
    const proof = proveMcpProtocol(protocol);
    protocols.set(identityKey, proof);
    shared?.protocols.set(endpoint, proof);
  }

  /**
   * The most recent proof for this identity or, through a shared config, for
   * the endpoint. A legacy session negotiated before a later modern proof is
   * stale: the server accepts sessionless requests and may have dropped it.
   */
  function currentProtocol(identityKey: string, endpoint: string): McpProtocol | undefined {
    const own = protocols.get(identityKey);
    const other = shared?.protocols.get(endpoint);
    if (!own) return other?.protocol;
    if (!other) return own.protocol;
    return other.sequence > own.sequence ? other.protocol : own.protocol;
  }

  async function withLease<T>(
    runId: string | undefined,
    operation: (lease: McpRequestLease) => Promise<T>,
  ): Promise<T> {
    const lease: McpRequestLease = { runId, closed: false };
    leases.add(lease);
    try {
      return await operation(lease);
    } finally {
      leases.delete(lease);
    }
  }

  async function initialize(
    key: string,
    endpoint: string,
    headers: Headers,
    requestFetch: typeof fetch,
    signal: AbortSignal | undefined,
    runId: string | undefined,
    identityKey: string,
  ): Promise<RemoteMcpSession> {
    const pending = initializing.get(key);
    if (pending) return await pending;
    const promise = (async () => {
      const initHeaders = copyNativeHeaders(headers);
      reflectApply(HeadersPrototypeDelete, initHeaders, ["Mcp-Session-Id"]);
      reflectApply(HeadersPrototypeDelete, initHeaders, ["MCP-Protocol-Version"]);
      reflectApply(HeadersPrototypeSet, initHeaders, ["Mcp-Method", "initialize"]);
      reflectApply(HeadersPrototypeDelete, initHeaders, ["Mcp-Name"]);
      let sessionId: string | undefined;
      let cleanupHeaders: Headers | undefined;
      const requestId = `${id}:initialize`;
      const payload = await postJsonRpc(
        endpoint,
        initHeaders,
        {
          jsonrpc: "2.0",
          id: requestId,
          method: "initialize",
          params: {
            protocolVersion: LEGACY_MCP_VERSIONS[0],
            capabilities: {},
            clientInfo: MCP_CLIENT_INFO,
          },
        },
        requestFetch,
        signal,
        MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
        REMOTE_MCP_REQUEST_TIMEOUT_MS,
        (response) => {
          sessionId = reflectApply(HeadersPrototypeGet, response.headers, ["Mcp-Session-Id"]) ??
            undefined;
          if (isValidMcpSessionId(sessionId)) {
            // The server has minted a session even if parsing or validation fails.
            cleanupHeaders = copyNativeHeaders(initHeaders);
            reflectApply(HeadersPrototypeSet, cleanupHeaders, ["Mcp-Session-Id", sessionId]);
            reflectApply(HeadersPrototypeSet, cleanupHeaders, [
              "MCP-Protocol-Version",
              LEGACY_MCP_VERSIONS[0],
            ]);
            cleanupRequests.set(++nextCleanupId, {
              sourceKey: key,
              endpoint,
              headers: cleanupHeaders,
              sessionId,
              runId,
            });
          }
        },
      );
      const result = getJsonRpcResult(payload, requestId);
      if (
        !isRecord(result) || typeof result.protocolVersion !== "string" ||
        !LEGACY_MCP_VERSIONS.includes(result.protocolVersion)
      ) {
        throw protocolError("Remote MCP initialize returned an unsupported protocol version");
      }
      if (
        sessionId !== undefined && !isValidMcpSessionId(sessionId)
      ) {
        throw protocolError("Remote MCP initialize returned an invalid session identifier");
      }
      const session = { version: result.protocolVersion, sessionId };
      reflectApply(HeadersPrototypeSet, initHeaders, ["MCP-Protocol-Version", session.version]);
      if (cleanupHeaders) {
        reflectApply(HeadersPrototypeSet, cleanupHeaders, [
          "MCP-Protocol-Version",
          session.version,
        ]);
      }
      if (sessionId) reflectApply(HeadersPrototypeSet, initHeaders, ["Mcp-Session-Id", sessionId]);
      reflectApply(HeadersPrototypeSet, initHeaders, ["Mcp-Method", "notifications/initialized"]);
      await postJsonRpc(
        endpoint,
        initHeaders,
        {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        },
        requestFetch,
        signal,
        MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
        REMOTE_MCP_REQUEST_TIMEOUT_MS,
      );
      sessions.set(key, session);
      recordProtocol(identityKey, endpoint, "legacy");
      return session;
    })();
    initializing.set(key, promise);
    try {
      return await promise;
    } finally {
      initializing.delete(key);
    }
  }

  async function request(options: McpRequestOptions, lease: McpRequestLease): Promise<unknown> {
    const { endpoint, headers, requestFetch, signal, maxBytes, operation, runId } = options;
    const snapshot = snapshotBoundedJsonValue(options.body, MAX_REMOTE_MCP_REQUEST_BYTES);
    if (!snapshot.success || !isRecord(snapshot.value)) {
      throw new TypeError("Remote MCP JSON-RPC request must be a bounded JSON object");
    }
    const body = snapshot.value;
    const key = await remoteMcpSessionKey(endpoint, headers, runId);
    // Schema annotations and protocol support describe the endpoint and
    // credentials, not a run, so they hold for calls under any run.
    const identityKey = await remoteMcpSessionKey(endpoint, headers);
    // Session setup never uses a call-only transport such as hosted admission.
    const sessionFetch = getRequestFetch(endpoint);
    const establish = () => {
      // Disposal may have run while this request awaited the server. A session
      // minted now would outlive the cleanup that already finished.
      if (lease.closed) throw new Error("Remote MCP source was disposed during the request");
      return initialize(key, endpoint, headers, sessionFetch, signal, runId, identityKey);
    };
    const send = (session?: RemoteMcpSession) => {
      const annotations = parameterHeaders.get(identityKey) ??
        shared?.parameterHeaders.get(endpoint);
      const built = buildMcpRequest(headers, body, session, annotations);
      return postJsonRpc(
        endpoint,
        built.headers,
        built.body,
        requestFetch,
        signal,
        maxBytes,
        operation === "execution" ? REMOTE_MCP_TOOL_CALL_TIMEOUT_MS : REMOTE_MCP_REQUEST_TIMEOUT_MS,
        undefined,
        options.onText,
      );
    };
    if (initializing.has(key)) await initializing.get(key);
    let session = sessions.get(key);
    const protocol = currentProtocol(identityKey, endpoint);
    if (session && protocol === "modern") {
      // Negotiated before a later sessionless success; the server may have dropped it.
      sessions.delete(key);
      session = undefined;
    }
    if (!session && operation === "execution" && protocol === "legacy") {
      // Initialization happens before the call is sent, so a failure here never
      // leaves a side-effecting request to replay.
      session = await establish();
    }
    try {
      const result = await send(session);
      if (!session) {
        // A sessionless success proves the modern protocol, so a later call
        // must not initialize a session the server may no longer accept.
        recordProtocol(identityKey, endpoint, "modern");
      }
      return result;
    } catch (error) {
      if (!shouldNegotiateSession(error, session, operation)) throw error;
      if (session && sessions.get(key) === session) sessions.delete(key);
      if (session && currentProtocol(identityKey, endpoint) === "modern") {
        // A concurrent request proved sessionless support while this one used
        // its rejected session; a new legacy handshake would fail there.
        if (operation === "discovery-page") throw new RemoteMCPDiscoveryRestart();
        return await send();
      }
      const renewed = sessions.get(key) ?? await establish();
      // A pagination cursor belongs to the session that issued it.
      if (operation === "discovery-page") throw new RemoteMCPDiscoveryRestart();
      return await send(renewed);
    }
  }

  async function listPages(
    endpoint: string,
    headers: Headers,
    listMeta: Record<string, unknown> | undefined,
    context: ToolExecutionContext | undefined,
    lease: McpRequestLease,
  ): Promise<ToolDefinition[]> {
    const catalog = createToolListAccumulator();
    let totalCharacters = 0;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_REMOTE_MCP_TOOL_LIST_PAGES; page += 1) {
      const requestId = `${id}:tools:list`;
      const params = {
        ...(cursor !== undefined ? { cursor } : {}),
        ...(listMeta !== undefined ? { _meta: listMeta } : {}),
      };
      const payload = await request({
        endpoint,
        headers,
        body: {
          jsonrpc: "2.0",
          id: requestId,
          method: listMethod,
          ...(Object.keys(params).length > 0 ? { params } : {}),
        },
        requestFetch: getRequestFetch(endpoint),
        signal: readSignal(context),
        maxBytes: listLimits?.pageBytes ?? MAX_REMOTE_MCP_TOOL_LIST_RESPONSE_BYTES,
        onText: listLimits && ((text) => {
          totalCharacters += text.length;
          if (totalCharacters > listLimits.totalCharacters) {
            throw protocolError(
              `Remote MCP tools/list exceeded ${listLimits.totalCharacters} characters`,
            );
          }
        }),
        operation: cursor === undefined ? "discovery" : "discovery-page",
        runId: context?.runId,
      }, lease);
      const { definitions, nextCursor } = withSpanSync(
        "mcp.normalizeToolList",
        () => normalizeToolListPage(getJsonRpcResult(payload, requestId)),
      );
      withSpanSync("mcp.collectToolList", () => catalog.accept(definitions));
      if (nextCursor === undefined) {
        parameterHeaders.set(await remoteMcpSessionKey(endpoint, headers), catalog.annotations);
        shared?.parameterHeaders.set(endpoint, catalog.annotations);
        return catalog.definitions;
      }
      cursor = catalog.advance(nextCursor);
    }
    throw protocolError(
      `Remote MCP tools/list exceeded ${MAX_REMOTE_MCP_TOOL_LIST_PAGES} pages`,
    );
  }

  async function executeWithLease(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
    lease: McpRequestLease,
  ): Promise<unknown> {
    const ready = remoteMcpDispatchObserver(context);
    const endpoint = validateRemoteMcpEndpoint(await resolveValue(config.endpoint, context));
    const headers = await resolveHeaders(config.headers, context);
    const runMeta = buildRunContextMeta(context, endpoint);
    const admissionFetch = platformAdmission
      ? getHostedToolCallAdmissionRequestFetch(endpoint)
      : undefined;
    const namesCalls = platformAdmission &&
      (admissionFetch !== undefined || endpointBindsToolAuthorization(endpoint));
    const approvedCall = namesCalls ? registeredToolCall(toolName) : undefined;
    const enclosingCall = namesCalls ? enclosingToolCall(toolName) : undefined;
    const meta = approvedCall || enclosingCall
      ? {
        ...runMeta,
        ...(approvedCall ? { registered_tool_call: approvedCall } : {}),
        ...(enclosingCall ? { enclosing_tool_call: enclosingCall } : {}),
      }
      : runMeta;
    const requestId = `${id}:tools:call:${toolName}`;

    try {
      const transport = admissionFetch ?? getRequestFetch(endpoint);
      const payload = await request({
        endpoint,
        headers,
        body: {
          jsonrpc: "2.0",
          id: requestId,
          method: callMethod,
          params: {
            name: toolName,
            arguments: args,
            ...(meta ? { _meta: meta } : {}),
          },
        },
        // Only a platform source may carry the run's writer token and the
        // call's admission receipt. Any other source sends the plain request.
        requestFetch: ready && transport === guardedOutboundFetch
          ? (url, init) => guardedOutboundFetchWithUploadObserver(url, init, ready)
          : transport,
        signal: readSignal(context),
        maxBytes: MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
        operation: "execution",
        runId: context?.runId,
      }, lease);

      const result = getJsonRpcResult(payload, requestId, true);
      if (isJsonRpcToolErrorResult(result)) {
        return preserveToolExecutionErrorMarker(
          normalizeKnownToolError(result.result, toolName, endpoint, context),
        );
      }
      // The response text is already bounded, so one string may use the whole response.
      const resultSnapshot = snapshotBoundedParsedJsonValue(
        result,
        MAX_REMOTE_MCP_CALL_RESPONSE_BYTES,
      );
      if (!resultSnapshot.success) {
        throw protocolError("Remote MCP tools/call returned an unbounded JSON result");
      }
      return normalizeCallToolResult({
        result: resultSnapshot.value,
        toolName,
        endpoint,
        context,
      });
    } catch (error) {
      const normalizedError = normalizeKnownToolException(error, toolName, endpoint, context);
      if (normalizedError) {
        return normalizedError;
      }
      throw error;
    }
  }

  return {
    id,
    async dispose(context) {
      // Requests still waiting on the server may not negotiate a session after
      // this point; handshakes already running are awaited and terminated.
      for (const lease of leases) {
        if (!context || lease.runId === context.runId) lease.closed = true;
      }
      const handshakes: Array<{ settled: Promise<RemoteMcpSession> }> = [];
      for (const entry of initializing) {
        defineOwnDataProperty(handshakes, handshakes.length, { settled: entry[1] });
      }
      await allPrivatePromises(
        mapPrivateArray(
          handshakes,
          (handshake) => chainPrivatePromise(handshake.settled, () => undefined, () => undefined),
        ),
      );
      const selected: Array<{ endpoint: string; headers: Headers }> = [];
      // Native iterator entries are indexed directly. Destructuring would call
      // a project-patched Array iterator with the retained session credentials.
      for (const entry of cleanupRequests) {
        const cleanup = entry[1];
        if (context && cleanup.runId !== context.runId) continue;
        sessions.delete(cleanup.sourceKey);
        cleanupRequests.delete(entry[0]);
        defineOwnDataProperty(selected, selected.length, cleanup);
      }
      const firstError = await terminateMcpSessions(selected, getRequestFetch);
      if (!context) {
        sessions.clear();
        parameterHeaders.clear();
        protocols.clear();
      }
      if (firstError !== undefined) throw firstError;
    },
    listTools(context) {
      // The lease spans configuration resolution and every page, so disposal
      // during any of those awaits closes it.
      return withLease(context?.runId, async (lease) => {
        const endpoint = validateRemoteMcpEndpoint(await resolveValue(config.endpoint, context));
        const headers = await resolveHeaders(config.headers, context);
        const listMeta = config.listMeta === undefined ? undefined : Object.fromEntries(
          Object.entries(config.listMeta).filter(([key]) => key !== "tool_call_admission"),
        );

        // A session renewed mid-pagination invalidates earlier cursors, so the
        // catalog is rebuilt from the first page, at most once.
        try {
          return await listPages(endpoint, headers, listMeta, context, lease);
        } catch (error) {
          if (!(error instanceof RemoteMCPDiscoveryRestart)) throw error;
        }
        try {
          return await listPages(endpoint, headers, listMeta, context, lease);
        } catch (error) {
          if (!(error instanceof RemoteMCPDiscoveryRestart)) throw error;
          throw protocolError("Remote MCP session was renewed again during tools/list pagination");
        }
      });
    },

    executeTool(toolName, args, context) {
      return withLease(context?.runId, (lease) => executeWithLease(toolName, args, context, lease));
    },
  };
}

/**
 * Create a remote MCP source with the framework's guarded outbound transport.
 *
 * The source does not attach the hosted run's writer token or the tool call's
 * admission receipt, also when a cloud agent service's `createRemoteToolSource`
 * builds it. Veryfront's own services create those platform sources through
 * `veryfront/internal/agent`.
 */
export function createRemoteMCPToolSource(
  config: RemoteMCPToolSourceConfig,
): RemoteToolSource {
  return createRemoteMCPToolSourceWithFetch(config, () => guardedOutboundFetch, false);
}

/**
 * {@link createRemoteMCPToolSource} with other limits for a tools/list listing.
 *
 * @internal
 */
export function createRemoteMCPToolSourceWithListLimits(
  config: RemoteMCPToolSourceConfig,
  listLimits: RemoteMCPListLimits | undefined,
): RemoteToolSource {
  return createRemoteMCPToolSourceWithFetch(config, () => guardedOutboundFetch, false, listLimits);
}

/**
 * Create a host-owned platform MCP source. Inside a hosted tool call it sends
 * the run's writer token and the call's admission receipt to the owning API
 * MCP endpoint.
 *
 * @internal Host code only. Never re-export this from a public entry point.
 */
export function createPlatformRemoteMCPToolSource(
  config: RemoteMCPToolSourceConfig,
): RemoteToolSource {
  return createRemoteMCPToolSourceWithFetch(config, () => guardedOutboundFetch, true);
}

/**
 * Claim the factory for this deployment's platform MCP sources.
 *
 * Inside a hosted tool call, sources from this factory send the run's writer
 * token and the call's admission receipt to the owning Veryfront API MCP
 * endpoint. You must call it once, at process startup, before you start the
 * Veryfront service and before any project code loads. A second call, or a
 * call after the service has started, throws.
 *
 * @example
 * ```ts
 * import { claimPlatformRemoteMCPToolSourceFactory } from "veryfront/internal/agent";
 *
 * const createPlatformSource = claimPlatformRemoteMCPToolSourceFactory();
 * ```
 */
export function claimPlatformRemoteMCPToolSourceFactory(): (
  config: RemoteMCPToolSourceConfig,
) => RemoteToolSource {
  takePlatformSourceFactoryClaim();
  return (config) => createPlatformRemoteMCPToolSource(config);
}

/** Deployment-owned transport policy for trusted MCP endpoint roots. */
export interface RemoteMCPToolSourceTransportOptions {
  /**
   * Complete endpoint URLs allowed to use {@link requestFetch}. An endpoint
   * whose path ends in `/mcp` also allows its project routes, for example
   * `/projects/<id>/mcp` next to `/mcp`. The query string of a request is not
   * compared.
   */
  trustedEndpoints: readonly string[];
  /** Host transport captured by the trusted deployment at startup. */
  requestFetch: typeof fetch;
}

interface ParsedTrustedEndpoint {
  normalized: string;
  origin: string;
  pathname: string;
}

function parseTrustedEndpoint(value: string): ParsedTrustedEndpoint | undefined {
  if (
    !urlProtocolGetter || !urlUsernameGetter || !urlPasswordGetter ||
    !urlSearchGetter || !urlHashGetter || !urlOriginGetter ||
    !urlPathnameGetter
  ) return undefined;
  try {
    const url = new NativeURL(value);
    const protocol = reflectApply(urlProtocolGetter, url, []) as string;
    if (protocol !== "http:" && protocol !== "https:") return undefined;
    if (
      reflectApply(urlUsernameGetter, url, []) ||
      reflectApply(urlPasswordGetter, url, []) ||
      reflectApply(urlSearchGetter, url, []) ||
      reflectApply(urlHashGetter, url, [])
    ) return undefined;
    const origin = reflectApply(urlOriginGetter, url, []) as string;
    const pathname = reflectApply(urlPathnameGetter, url, []) as string;
    return {
      normalized: `${origin}${pathname}`,
      origin,
      pathname,
    };
  } catch {
    return undefined;
  }
}

/**
 * Parse a safe MCP request URL while preserving its query string.
 *
 * Trusted transport is selected from the parsed scheme, origin, and path only;
 * query parameters remain part of the request URL and cannot change that target.
 */
function parseMcpRequestEndpoint(value: string): ParsedTrustedEndpoint | undefined {
  if (
    !urlProtocolGetter || !urlUsernameGetter || !urlPasswordGetter ||
    !urlHashGetter || !urlOriginGetter || !urlPathnameGetter
  ) return undefined;
  try {
    const url = new NativeURL(value);
    const protocol = reflectApply(urlProtocolGetter, url, []) as string;
    if (protocol !== "http:" && protocol !== "https:") return undefined;
    if (
      reflectApply(urlUsernameGetter, url, []) ||
      reflectApply(urlPasswordGetter, url, []) ||
      reflectApply(urlHashGetter, url, [])
    ) return undefined;
    const origin = reflectApply(urlOriginGetter, url, []) as string;
    const pathname = reflectApply(urlPathnameGetter, url, []) as string;
    return { normalized: `${origin}${pathname}`, origin, pathname };
  } catch {
    return undefined;
  }
}

function normalizeMcpRequestEndpoint(value: string): string | undefined {
  return parseMcpRequestEndpoint(value)?.normalized;
}

/**
 * Create a remote MCP source factory with narrowly scoped host transport.
 *
 * Exact trusted endpoints and their project-scoped MCP routes use the supplied
 * transport. All other resolved endpoints retain the guarded outbound path.
 */
export function createRemoteMCPToolSourceFactoryWithTransport(
  options: RemoteMCPToolSourceTransportOptions,
): (config: RemoteMCPToolSourceConfig) => RemoteToolSource {
  return createTransportSourceFactory(options, false);
}

/**
 * Host-owned variant of {@link createRemoteMCPToolSourceFactoryWithTransport}
 * whose sources are platform sources.
 *
 * @internal Host code only. Never re-export this from a public entry point.
 */
export function createPlatformRemoteMCPToolSourceFactoryWithTransport(
  options: RemoteMCPToolSourceTransportOptions,
): (config: RemoteMCPToolSourceConfig) => RemoteToolSource {
  return createTransportSourceFactory(options, true);
}

function createTransportSourceFactory(
  options: RemoteMCPToolSourceTransportOptions,
  platformAdmission: boolean,
): (config: RemoteMCPToolSourceConfig) => RemoteToolSource {
  const { requestFetch } = options;
  const trustedEndpoints = new Set<string>();
  const trustedEndpointUrls: ParsedTrustedEndpoint[] = [];
  for (const value of options.trustedEndpoints) {
    const endpointUrl = parseTrustedEndpoint(value);
    if (!endpointUrl) {
      throw new TypeError("Invalid trusted endpoint");
    }
    trustedEndpoints.add(endpointUrl.normalized);
    trustedEndpointUrls.push(endpointUrl);
  }

  return (config) =>
    createRemoteMCPToolSourceWithFetch(
      config,
      (endpoint) =>
        isTrustedDeploymentMcpEndpoint(endpoint, trustedEndpoints, trustedEndpointUrls)
          ? requestFetch
          : guardedOutboundFetch,
      platformAdmission,
    );
}

function isTrustedDeploymentMcpEndpoint(
  endpoint: string,
  trustedEndpoints: ReadonlySet<string>,
  trustedEndpointUrls: readonly ParsedTrustedEndpoint[],
): boolean {
  const normalizedEndpoint = normalizeMcpRequestEndpoint(endpoint);
  if (!normalizedEndpoint) return false;
  if (trustedEndpoints.has(normalizedEndpoint)) return true;

  const endpointUrl = parseMcpRequestEndpoint(endpoint);
  if (!endpointUrl) return false;

  for (const trustedUrl of trustedEndpointUrls) {
    if (endpointUrl.origin !== trustedUrl.origin) continue;

    const trustedPath = trustedUrl.pathname.replace(/(?<!\/)\/+$/, "");
    if (!trustedPath.endsWith("/mcp")) continue;
    const projectPathPrefix = `${trustedPath.slice(0, -4)}/projects/`;
    if (!endpointUrl.pathname.startsWith(projectPathPrefix)) continue;
    const projectScopedPath = endpointUrl.pathname.slice(projectPathPrefix.length);
    if (/^[^/]+\/mcp\/?$/.test(projectScopedPath)) return true;
  }

  return false;
}

/** @internal Return only the HTTP status, never the remote response body. */
export function remoteMcpHttpStatus(error: unknown): number | undefined {
  return error instanceof RemoteMCPHttpError ? error.status : undefined;
}
