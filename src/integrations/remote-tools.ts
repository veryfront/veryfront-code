import {
  enclosingToolCall,
  readRegisteredMcpServer,
  registeredToolCall,
} from "#veryfront/tool/registered-mcp-server.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { forEachPrivateArray } from "#veryfront/security/private-array.ts";
import { privateTextTrim } from "#veryfront/security/private-text.ts";
/**
 * Remote Integration Tools
 *
 * Fetches integration tool definitions from the API and executes calls through
 * integration-scoped and tool-scoped API routes. Discovery keeps the combined list
 * route during the compatibility window until the API exposes the configured
 * integration identities needed to issue scoped list requests without an N+1.
 *
 * Design: NO global registration. Tools are fetched per-request because
 * different projects expose different authorized integration tools. The agent runtime
 * calls these functions at tool-enumeration and tool-execution time.
 */

import { getApiBaseUrlEnv, getApiTokenEnv } from "#veryfront/config/env.ts";
import { claimWorkerHelperReader } from "#veryfront/agent/runtime/worker-helper-credential.ts";
import { resolveIntegrationCallToken } from "./verified-integration-helper-context.ts";
import { getEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import { defineError, retryWithBackoff, TIMEOUT_ERROR } from "#veryfront/errors";
import { INTEGRATION_TOOL_CALL_REFUSED } from "#veryfront/errors/integration-tool-call-refused.ts";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { getActiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  isIntegrationToolAllowedBySourcePolicy,
  parseIntegrationToolIdentity,
} from "#veryfront/integrations/source-policy.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  getHostBootEnv,
  getHostEnv,
  getHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import { createVeryfrontApiRequestUrlResolver } from "#veryfront/platform/adapters/veryfront-api-url.ts";
import {
  type BoundedJsonValue,
  snapshotBoundedJsonValue,
  snapshotBoundedParsedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { logger } from "#veryfront/utils";
import { getHostIntegrationTools } from "./host-integration-tools.ts";
import { resolveStudioOrigin } from "./studio-origin.ts";
import { getActiveCodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { createCodeToolCallRecorder } from "./code-tool-call-events.ts";
import {
  hasProjectIdentityControlCharacters,
  isCanonicalProjectSlug,
} from "#veryfront/utils/project-identity.ts";
import {
  InvalidResponseBodyError,
  readResponseTextPrefix,
} from "#veryfront/utils/response-body.ts";

import {
  createIntegrationRequestSignalScope,
  discardResponseBody,
  dispatchIntegrationApiRequest,
  isValidIntegrationApiToken as isValidApiToken,
  readBoundedResponseJson,
} from "./integration-transport.ts";
import {
  readIntegrationFailureCondition as readRemoteFailureCondition,
  readIntegrationHttpProblem,
} from "./integration-condition.ts";

import type { ToolDefinition, ToolDiscoveryMetadata, ToolExecutionContext } from "#veryfront/tool";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import { isIntegrationAuthenticationActionResult } from "#veryfront/tool/result.ts";
import { isWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import {
  INTEGRATION_REQUEST_TIMEOUT_MS,
  INTEGRATION_TOOL_LIST_RETRY_DELAY_MS,
  MAX_INTEGRATION_API_ERROR_RESPONSE_BYTES,
  MAX_INTEGRATION_CALL_REQUEST_BYTES,
  MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
  MAX_INTEGRATION_TOOL_LIST_ATTEMPTS,
  MAX_INTEGRATION_TOOL_LIST_RESPONSE_BYTES,
  MAX_REMOTE_INTEGRATION_CONTEXT_ID_LENGTH,
  MAX_REMOTE_INTEGRATION_TOOL_DEFINITIONS,
  MAX_REMOTE_INTEGRATION_TOOL_DESCRIPTION_LENGTH,
  MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH,
  MAX_REMOTE_INTEGRATION_TOOL_SCHEMA_BYTES,
  MAX_REMOTE_INTEGRATION_TOOL_SCHEMA_DEPTH,
} from "./limits.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RemoteToolDefinition {
  registeredMcpServer?: ToolDefinition["registeredMcpServer"];
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  discovery?: ToolDiscoveryMetadata;
}

/**
 * A non-2xx response from the integration tools API. Instances carry the
 * upstream status as their own status, so discovery can tell an unusable
 * request apart from a real service failure.
 */
const INTEGRATION_TOOL_LIST_REQUEST_FAILED = defineError({
  slug: "integration-tool-list-request-failed",
  category: "RUNTIME",
  status: 502,
  title: "Integration tools API request failed",
  suggestion: "Check the integration API base URL and credential, then retry",
});

interface RemoteIntegrationExecutionContext {
  readonly hasExplicitCredential: boolean;
  /** Set by workflow tool steps: a refused call throws instead of returning an error result. */
  readonly throwOnRefusal: boolean;
  readonly authToken: unknown;
  readonly projectSlug: unknown;
  readonly runId: unknown;
  readonly agentId: unknown;
  readonly abortSignal: AbortSignal | undefined;
}

/**
 * Result of listing the integration tools available to the current run.
 *
 * @beta
 */
export type RemoteIntegrationToolDiscoveryResult =
  | { readonly status: "ok"; readonly tools: ToolDefinition[] }
  | { readonly status: "unavailable"; readonly reason: "request_failed" };

type RemoteIntegrationToolCatalogResult =
  | { readonly status: "ok"; readonly tools: RemoteToolDefinition[] }
  | { readonly status: "unavailable"; readonly reason: "request_failed" };

interface RemoteIntegrationToolDiscoveryCacheEntry {
  readonly toolListUrl: string;
  readonly token: string;
  readonly projectSlug: string | undefined;
  readonly result: Promise<RemoteIntegrationToolCatalogResult>;
}

interface RemoteIntegrationToolDiscoveryScope {
  entry?: RemoteIntegrationToolDiscoveryCacheEntry;
}

const remoteIntegrationToolDiscoveryStorage = new AsyncLocalStorage<
  RemoteIntegrationToolDiscoveryScope
>();
const requestIntegrationToolDiscoveryScopes = new WeakMap<
  object,
  RemoteIntegrationToolDiscoveryScope
>();

const utf8Encoder = new TextEncoder();
const EMPTY_REMOTE_INTEGRATION_CONTEXT: RemoteIntegrationExecutionContext = Object.freeze({
  hasExplicitCredential: false,
  throwOnRefusal: false,
  authToken: undefined,
  projectSlug: undefined,
  runId: undefined,
  agentId: undefined,
  abortSignal: undefined,
});

/** Run a callback with one integration-tool discovery result shared by all continuations. */
export function runWithRemoteIntegrationToolDiscoveryScope<T>(
  callback: () => Promise<T>,
): Promise<T> {
  return remoteIntegrationToolDiscoveryStorage.run({}, callback);
}

function getRemoteIntegrationToolDiscoveryScope():
  | RemoteIntegrationToolDiscoveryScope
  | undefined {
  const runScope = remoteIntegrationToolDiscoveryStorage.getStore();
  if (runScope) return runScope;

  const requestContext = getRuntimeRequestContext();
  if (!requestContext) return undefined;

  let requestScope = requestIntegrationToolDiscoveryScopes.get(requestContext);
  if (!requestScope) {
    requestScope = {};
    requestIntegrationToolDiscoveryScopes.set(requestContext, requestScope);
  }
  return requestScope;
}

function snapshotToolExecutionContext(
  context: ToolExecutionContext | undefined,
  includeCallMetadata: boolean,
): RemoteIntegrationExecutionContext {
  if (context === undefined) return EMPTY_REMOTE_INTEGRATION_CONTEXT;
  if (typeof context !== "object" || context === null) {
    throw new TypeError("Integration tool execution context must be an object");
  }

  const readOwnDataProperty = (key: string): { present: boolean; value: unknown } => {
    const descriptor = Reflect.getOwnPropertyDescriptor(context, key);
    if (!descriptor) return { present: false, value: undefined };
    if (!("value" in descriptor)) {
      throw new TypeError(
        `Integration tool execution context property "${key}" must be a data property`,
      );
    }
    return { present: true, value: descriptor.value };
  };

  try {
    const authToken = readOwnDataProperty("authToken");
    const projectSlug = authToken.present
      ? readOwnDataProperty("projectSlug")
      : { present: false, value: undefined };
    const runId = includeCallMetadata
      ? readOwnDataProperty("runId")
      : { present: false, value: undefined };
    const agentId = includeCallMetadata
      ? readOwnDataProperty("agentId")
      : { present: false, value: undefined };
    // Strict `=== false` only: an absent marker means the id is a real
    // control-plane run and stays bindable.
    const runIdBinds = includeCallMetadata
      ? readOwnDataProperty("runIdBindsToolAuthorization")
      : { present: false, value: undefined };
    // `abortSignal` is the name used before 0.1.1296; the runtime sets both.
    const signals = (["signal", "abortSignal"] as const).map((key) => {
      const { value } = readOwnDataProperty(key);
      if (value !== undefined && !(value instanceof AbortSignal)) {
        throw new TypeError(`Integration tool execution context ${key} must be an AbortSignal`);
      }
      return value;
    });

    return Object.freeze({
      hasExplicitCredential: authToken.present,
      // Executor-owned: a `workflowStep` field in application context never sets it.
      throwOnRefusal: isWorkflowToolStepContext(context),
      authToken: authToken.value,
      projectSlug: projectSlug.value,
      runId: runIdBinds.value === false ? undefined : runId.value,
      agentId: agentId.value,
      abortSignal: readSignal({ signal: signals[0], abortSignal: signals[1] } as {
        signal?: AbortSignal;
      }),
    });
  } catch (cause) {
    throw new TypeError("Invalid integration tool execution context", { cause });
  }
}

// ---------------------------------------------------------------------------
// Per-request token resolution
// ---------------------------------------------------------------------------

const resolveWorkerHelper = claimWorkerHelperReader("integrations");

/**
 * Which credential a framework integration request carries. `run` is the exact run
 * credential held privately by the host; both helper kinds narrow it away from project
 * code, and `host` is a single-project runtime's own credential.
 */
type IntegrationRequestCredentialKind = "run" | "worker-helper" | "scoped-helper" | "host";

/**
 * Resolve the API token for the active runtime mode.
 * Proxy mode requires a valid request-scoped project token. Single-project
 * runtimes may use their process-wide environment token.
 */
function resolveRequestAuth(
  context: RemoteIntegrationExecutionContext,
): {
  baseUrl: string;
  token: string | undefined;
  credentialKind?: IntegrationRequestCredentialKind;
} {
  const requestContext = context.hasExplicitCredential ? null : getRuntimeRequestContext();
  const baseUrl = getApiBaseUrlEnv();
  if (context.hasExplicitCredential || requestContext) {
    const credential = context.hasExplicitCredential ? context.authToken : requestContext?.token;
    if (!isValidApiToken(credential)) return { baseUrl, token: undefined };
    const helper = resolveWorkerHelper(credential);
    if (helper) return { ...helper, credentialKind: "worker-helper" };
    const token = resolveIntegrationCallToken(credential);
    const credentialKind: IntegrationRequestCredentialKind = token === credential
      ? "run"
      : "scoped-helper";
    if (context.hasExplicitCredential) return { baseUrl, token, credentialKind };
    // The request may carry the runtime's own host credential rather than a run
    // credential, which is what sends it over the host-private API origin.
    if (token === getHostSecret("VERYFRONT_API_TOKEN")) {
      return {
        baseUrl: requireHostPrivateApiHttps(resolveHostOwnedApiBaseUrl()),
        token,
        credentialKind: "host",
      };
    }
    return { baseUrl, token, credentialKind };
  }
  // A connected worker keeps its invocation token out of project tool contexts.
  const worker = resolveWorkerHelper(undefined);
  if (worker) return { ...worker, credentialKind: "worker-helper" };
  if (getEnvironmentConfig().proxyMode) return { baseUrl, token: undefined };

  // Single-project runtimes may also authenticate from a stored
  // `veryfront login`. That credential is registered host-privately rather than
  // exported into the process environment, so it never reaches the environment snapshot
  // `getApiTokenEnv()` reads; `getHostEnv` is the only reader that resolves it
  // and project code cannot reach it. Without this fallback a CLI-authenticated
  // `dev`, `start`, or `eval` run discovers no integration tools and every call
  // fails with `no_api_token`.
  // An unusable exported value (blank, or otherwise not a valid token) must not
  // shadow the stored credential, so the snapshot only wins when it is valid.
  const environmentToken = getApiTokenEnv();
  if (isValidApiToken(environmentToken)) {
    return { baseUrl, token: environmentToken, credentialKind: "host" };
  }

  const hostToken = getHostEnv("VERYFRONT_API_TOKEN");
  if (!isValidApiToken(hostToken)) return { baseUrl, token: undefined };
  return {
    baseUrl: requireHostPrivateApiHttps(resolveHostOwnedApiBaseUrl()),
    token: hostToken,
    credentialKind: "host",
  };
}

/**
 * A receipt for the credential class one framework integration request carried, so
 * runtime credential isolation stays readable on a live deployment
 * (veryfront-issue-inbox#4019). Only the class and the request target are recorded;
 * no credential value is ever logged.
 *
 * A narrowed credential is the isolation receipt, so it is readable without debug
 * logging. The run credential keeps a debug receipt, so a request that fell back is
 * still distinguishable from a request that was never made.
 *
 * Dispatch is marked from the transport's hook and recorded once the request settles,
 * at most once: a receipt then counts requests that went out, not credentials that
 * were selected. A cached discovery, a rejected argument snapshot and a pre-send
 * origin failure send nothing, and a retried discovery is still one discovery.
 *
 * A cancelled request records nothing. The dev connection check runs a discovery that
 * shutdown may interrupt, and every diagnostic on that path stays silent once the
 * signal is aborted; a receipt is not the line that breaks that silence.
 *
 * The field is `requestAuthority`, not `credential`: log redaction masks every key
 * containing `credential`, which would hide the class the receipt exists to report.
 *
 * The receipt is built from object literals only, and emitting it never changes the
 * request: the logger facade forwards its arguments with an array spread, so project
 * code that replaced the array iterator would otherwise turn a receipt into a failed
 * discovery. A dropped receipt is the safe outcome; a broken integration call is not.
 */
function createIntegrationRequestCredentialReceipt(
  credentialKind: IntegrationRequestCredentialKind | undefined,
  phase: "discovery" | "call",
  target: { projectSlug: string | undefined; integration: string | undefined },
  abortSignal: AbortSignal | undefined,
): { markDispatched: () => void; record: () => void } {
  let dispatched = false;
  let recorded = false;
  return {
    markDispatched: () => {
      dispatched = true;
    },
    record: () => {
      if (credentialKind === undefined || !dispatched || recorded) return;
      recorded = true;
      const receipt = {
        requestAuthority: credentialKind,
        phase,
        ...(target.projectSlug === undefined ? {} : { projectSlug: target.projectSlug }),
        ...(target.integration === undefined ? {} : { integration: target.integration }),
      };
      try {
        if (abortSignal?.aborted) return;
        if (credentialKind === "scoped-helper" || credentialKind === "worker-helper") {
          logger.info("Framework integration request used a scoped helper credential", receipt);
          return;
        }
        logger.debug("Framework integration request used its own runtime credential", receipt);
      } catch {
        // A hostile global replaced something the logger reaches; keep serving the request.
      }
    },
  };
}

function normalizeProjectSlug(projectSlug: unknown): string | undefined {
  if (projectSlug === undefined) return undefined;
  if (typeof projectSlug !== "string") {
    throw new TypeError("Integration project slug must be a string");
  }
  const normalized = privateTextTrim(projectSlug);
  if (normalized.length === 0) return undefined;
  if (!isCanonicalProjectSlug(normalized)) {
    throw new TypeError("Integration project slug must be canonical");
  }
  return normalized;
}

function resolveRequestProjectSlug(
  context: RemoteIntegrationExecutionContext,
): string | undefined {
  if (context.hasExplicitCredential) {
    return normalizeProjectSlug(context.projectSlug);
  }

  const requestContext = getRuntimeRequestContext();
  if (requestContext) {
    return normalizeProjectSlug(requestContext.projectSlug);
  }
  return normalizeProjectSlug(getEnvironmentConfig().projectSlug);
}

/** Project slug and Studio origin of the request, when both the project and a credential are known. */
export function getRemoteIntegrationProjectTarget(
  context?: ToolExecutionContext,
): { projectSlug: string; studioOrigin?: string } | undefined {
  const requestContext = snapshotToolExecutionContext(context, false);
  const { baseUrl, token } = resolveRequestAuth(requestContext);
  const projectSlug = resolveRequestProjectSlug(requestContext);
  if (!baseUrl || !token || !projectSlug) return undefined;
  const studioOrigin = resolveStudioOrigin(baseUrl, getHostBootEnv("STUDIO_URL"));
  return studioOrigin ? { projectSlug, studioOrigin } : { projectSlug };
}

// ---------------------------------------------------------------------------
// API communication
// ---------------------------------------------------------------------------

function joinCallToolText(content: unknown[]): string {
  return content
    .map((item): string | undefined =>
      isRecord(item) && typeof item.text === "string" ? item.text : undefined
    )
    .filter((text): text is string => text !== undefined)
    .join("\n");
}

/** Text comes from a byte-bounded response, so one string may use the whole response bound. */
function parseJsonText(text: string): unknown {
  try {
    const snapshot = snapshotBoundedParsedJsonValue(
      JSON.parse(text),
      MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
    );
    return snapshot.success ? snapshot.value : undefined;
  } catch {
    return undefined;
  }
}

function applyRemoteFailureCondition(
  payload: unknown,
  text: string,
  condition: unknown,
): unknown {
  const validCondition = readRemoteFailureCondition(condition);
  if (validCondition === undefined) {
    if (isRecord(payload)) return payload;
    return { error: "tool_error", message: text };
  }

  if (
    isRecord(payload) && isIntegrationAuthenticationActionResult(payload)
  ) {
    return { ...payload, condition: validCondition };
  }

  let message = text;
  if (
    isRecord(payload) && typeof payload.message === "string" &&
    privateTextTrim(payload.message).length > 0
  ) {
    message = payload.message;
  }

  return {
    ...(isRecord(payload) ? payload : {}),
    error: validCondition.slug,
    status: validCondition.status,
    message,
    condition: validCondition,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonDepthWithin(value: BoundedJsonValue, maxDepth: number): boolean {
  const stack: Array<{ value: BoundedJsonValue; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    if (current.depth > maxDepth) return false;
    if (Array.isArray(current.value)) {
      for (const child of current.value) {
        stack.push({ value: child, depth: current.depth + 1 });
      }
      continue;
    }
    if (isRecord(current.value)) {
      for (const child of Object.values(current.value)) {
        stack.push({ value: child as BoundedJsonValue, depth: current.depth + 1 });
      }
    }
  }
  return true;
}

function parseRemoteToolDefinition(value: unknown): RemoteToolDefinition | undefined {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    value.name.length > MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH ||
    !isRemoteIntegrationTool(value.name) ||
    typeof value.description !== "string" ||
    value.description.length > MAX_REMOTE_INTEGRATION_TOOL_DESCRIPTION_LENGTH
  ) {
    return undefined;
  }

  const schemaSnapshot = snapshotBoundedJsonValue(value.inputSchema);
  if (
    !schemaSnapshot.success ||
    !isRecord(schemaSnapshot.value) ||
    !isJsonDepthWithin(schemaSnapshot.value, MAX_REMOTE_INTEGRATION_TOOL_SCHEMA_DEPTH)
  ) {
    return undefined;
  }

  const serializedSchema = JSON.stringify(schemaSnapshot.value);
  if (utf8Encoder.encode(serializedSchema).byteLength > MAX_REMOTE_INTEGRATION_TOOL_SCHEMA_BYTES) {
    return undefined;
  }

  const registeredMcpServer = readRegisteredMcpServer(value);
  const discovery = readToolDiscoveryMetadata(value);
  return {
    name: value.name,
    description: value.description,
    inputSchema: schemaSnapshot.value,
    ...(registeredMcpServer ? { registeredMcpServer } : {}),
    ...(discovery ? { discovery } : {}),
  };
}

function parseToolListResponse(value: unknown): RemoteToolDefinition[] | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.tools) ||
    value.tools.length > MAX_REMOTE_INTEGRATION_TOOL_DEFINITIONS
  ) {
    return undefined;
  }

  const definitions: RemoteToolDefinition[] = [];
  const names = new Set<string>();
  for (const candidate of value.tools) {
    const definition = parseRemoteToolDefinition(candidate);
    if (!definition || names.has(definition.name)) return undefined;
    names.add(definition.name);
    definitions.push(definition);
  }
  return definitions;
}

function snapshotRemoteToolArguments(
  args: Record<string, unknown>,
): Record<string, BoundedJsonValue> {
  const snapshot = snapshotBoundedJsonValue(args, MAX_INTEGRATION_CALL_REQUEST_BYTES);
  if (!snapshot.success || !isRecord(snapshot.value)) {
    throw new TypeError(
      "Remote integration tool arguments must be a bounded JSON object without accessors or cycles",
    );
  }
  return snapshot.value;
}

function serializeCallRequest(
  args: Record<string, unknown>,
  context: RemoteIntegrationExecutionContext,
): { serialized: string; argumentsJson: string } {
  for (
    const [label, value] of [
      ["run id", context.runId],
      ["agent id", context.agentId],
    ] as const
  ) {
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new TypeError(`Integration tool call ${label} must be a string`);
    }
    if (value.length > MAX_REMOTE_INTEGRATION_CONTEXT_ID_LENGTH) {
      throw new RangeError(
        `Integration tool call ${label} exceeds the ${MAX_REMOTE_INTEGRATION_CONTEXT_ID_LENGTH}-character limit`,
      );
    }
    if (
      value.length === 0 ||
      value !== privateTextTrim(value) ||
      hasProjectIdentityControlCharacters(value)
    ) {
      throw new TypeError(`Integration tool call ${label} must be a canonical identifier`);
    }
  }

  const snapshot = snapshotRemoteToolArguments(args);
  const body = {
    arguments: snapshot,
    ...(context.runId !== undefined ? { run_id: context.runId } : {}),
    ...(context.agentId !== undefined ? { agent_id: context.agentId } : {}),
  };
  const serialized = JSON.stringify(body);
  if (utf8Encoder.encode(serialized).byteLength > MAX_INTEGRATION_CALL_REQUEST_BYTES) {
    throw new RangeError(
      `Integration tool call request exceeds the ${MAX_INTEGRATION_CALL_REQUEST_BYTES}-byte limit`,
    );
  }
  return { serialized, argumentsJson: JSON.stringify(snapshot) };
}

async function fetchToolListAttempt(
  toolListUrl: string,
  token: string,
  projectSlug: string | undefined,
  signal: AbortSignal,
  onRequestDispatched: () => void,
): Promise<RemoteToolDefinition[]> {
  const response = await dispatchIntegrationApiRequest({
    requestUrl: toolListUrl,
    token,
    projectSlug,
    signal,
    method: "GET",
    onRequestDispatched,
  });
  // A response proves the request was sent, whatever transport answered it.
  onRequestDispatched();

  if (!response.ok) {
    // Throw so callers can distinguish a fetch failure from "no remote tools
    // available" (which returns an empty tools array with status 200).
    discardResponseBody(response);
    throw INTEGRATION_TOOL_LIST_REQUEST_FAILED.create({
      message: privateTextTrim(
        `Integration tools API returned ${response.status} ${response.statusText}`,
      ),
      status: response.status,
    });
  }

  const rawData = await readBoundedResponseJson(
    response,
    MAX_INTEGRATION_TOOL_LIST_RESPONSE_BYTES,
    signal,
    "Integration tools API list response",
  );
  const definitions = parseToolListResponse(rawData);
  if (!definitions) {
    throw new Error("Integration tools API returned unexpected response shape");
  }
  return definitions;
}

function createIntegrationRequestTimeoutError(): DOMException {
  return new DOMException(
    `Integration API request timed out after ${INTEGRATION_REQUEST_TIMEOUT_MS} ms`,
    "TimeoutError",
  );
}

async function fetchToolList(
  toolListUrl: string,
  token: string,
  projectSlug: string | undefined,
  context: RemoteIntegrationExecutionContext,
  onRequestDispatched: () => void,
): Promise<RemoteToolDefinition[]> {
  return await retryWithBackoff(
    async (signal) => {
      if (!signal) {
        throw new Error("Integration tool discovery retry signal is unavailable");
      }
      try {
        return await fetchToolListAttempt(
          toolListUrl,
          token,
          projectSlug,
          signal,
          onRequestDispatched,
        );
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        if (signal.aborted && error === signal.reason) {
          throw createIntegrationRequestTimeoutError();
        }
        throw error;
      }
    },
    {
      abortSignal: context.abortSignal,
      maxAttempts: MAX_INTEGRATION_TOOL_LIST_ATTEMPTS,
      timeoutMs: INTEGRATION_REQUEST_TIMEOUT_MS,
      shouldRetry: isTransientToolListFailure,
      computeDelay: (attempt) => INTEGRATION_TOOL_LIST_RETRY_DELAY_MS * (attempt + 1),
      onRetry: ({ error, attempt }) => {
        logger.debug("Retrying remote integration tool discovery after a transient failure", {
          attempt: attempt + 1,
          error: error.message,
        });
      },
    },
  );
}

/**
 * Transient tool-list failures worth another attempt: transport TypeErrors
 * from fetch dispatch or body streaming, and 5xx responses. Deterministic
 * response validation errors and request timeouts are not retried.
 */
function isTransientToolListFailure(err: unknown): boolean {
  const failure = snapshotVeryfrontError(err);
  if (failure?.slug === INTEGRATION_TOOL_LIST_REQUEST_FAILED.slug) {
    return failure.status >= 500;
  }
  return err instanceof TypeError && !(err instanceof InvalidResponseBodyError);
}

async function discoverRemoteIntegrationToolCatalog(
  toolListUrl: string,
  token: string,
  projectSlug: string | undefined,
  context: RemoteIntegrationExecutionContext,
  onRequestDispatched: () => void,
): Promise<RemoteIntegrationToolCatalogResult> {
  try {
    return {
      status: "ok",
      tools: await fetchToolList(toolListUrl, token, projectSlug, context, onRequestDispatched),
    };
  } catch (err) {
    context.abortSignal?.throwIfAborted();
    const error = err instanceof Error ? err.message : String(err);
    // The tools endpoint is project scoped. A runtime with no project slug and
    // a credential that carries no project claim — an unlinked local project
    // running on a `veryfront login` session — is rejected with 400. That is
    // the expected state for a project with no integrations, not a failure the
    // developer can act on, so it must not surface as an error.
    const failure = snapshotVeryfrontError(err);
    if (
      projectSlug === undefined &&
      failure?.slug === INTEGRATION_TOOL_LIST_REQUEST_FAILED.slug &&
      failure.status === 400
    ) {
      logger.debug("Skipped remote integration tools: no project scope for this runtime", {
        error,
      });
      return { status: "unavailable", reason: "request_failed" };
    }
    logger.error("Failed to fetch remote integration tool definitions", { error });
    return { status: "unavailable", reason: "request_failed" };
  }
}

function getRemoteIntegrationToolCatalog(
  toolListUrl: string,
  token: string,
  projectSlug: string | undefined,
  context: RemoteIntegrationExecutionContext,
  onRequestDispatched: () => void,
): Promise<RemoteIntegrationToolCatalogResult> {
  const scope = getRemoteIntegrationToolDiscoveryScope();
  const cached = scope?.entry;
  if (
    cached?.toolListUrl === toolListUrl &&
    cached.token === token &&
    cached.projectSlug === projectSlug
  ) {
    // A cached catalog sends nothing, so it records no credential receipt.
    return cached.result;
  }

  const result = discoverRemoteIntegrationToolCatalog(
    toolListUrl,
    token,
    projectSlug,
    context,
    onRequestDispatched,
  );
  if (scope) {
    const entry: RemoteIntegrationToolDiscoveryCacheEntry = {
      toolListUrl,
      token,
      projectSlug,
      result,
    };
    scope.entry = entry;
    void result.catch(() => {
      if (scope.entry === entry) scope.entry = undefined;
    });
  }
  return result;
}

function decodeRemoteToolFailure(
  result: Record<string, unknown>,
  hasStructuredContent: boolean,
  text: string,
): unknown {
  const parsed = hasStructuredContent && isRecord(result.structuredContent) &&
      Object.keys(result.structuredContent).length > 0
    ? result.structuredContent
    : parseJsonText(text);
  const condition = isRecord(result._meta) ? result._meta.condition : undefined;
  // The failure copies the text into `message`, so re-bound the decoded result.
  const failure = snapshotBoundedJsonValue(
    applyRemoteFailureCondition(parsed, text, condition),
    MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
    MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
  );
  if (!failure.success) {
    throw new TypeError("Integration tools API failure result exceeds the response bound");
  }
  return failure.value;
}

function decodeRemoteToolResult(result: BoundedJsonValue): unknown {
  // If MCP CallToolResult format, extract content.
  if (isRecord(result) && Array.isArray(result.content)) {
    const text = joinCallToolText(result.content);

    const hasStructuredContent = Object.hasOwn(result, "structuredContent");
    if (hasStructuredContent && !isRecord(result.structuredContent)) {
      throw new TypeError(
        "Integration tools API returned malformed MCP structured content",
      );
    }

    if (Object.hasOwn(result, "isError") && typeof result.isError !== "boolean") {
      throw new TypeError("Integration tools API returned a malformed MCP error marker");
    }
    if (result.isError === true) {
      return decodeRemoteToolFailure(result, hasStructuredContent, text);
    }

    if (hasStructuredContent) {
      if (!isRecord(result.structuredContent)) {
        throw new TypeError(
          "Integration tools API returned malformed MCP structured content",
        );
      }
      return result.structuredContent;
    }

    return parseJsonText(text) ?? text;
  }

  return result;
}

/** A string property with visible text, trimmed. */
function readNonBlankText(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && privateTextTrim(value).length > 0
    ? privateTextTrim(value)
    : undefined;
}

/**
 * The reason a refused call gives, from validated identity fields only. The message
 * is stored in run state, and provider or API text can carry secrets or customer data.
 * A slug comes from the call's validated `_meta.condition`, or from the API's own
 * non-2xx Problem body; a tool error's content is the provider's and never names one.
 */
function readSafeRefusalReason(
  provenance: { httpStatus?: number; conditionSlug?: string; apiProblem?: unknown },
): string {
  const slug = provenance.conditionSlug ??
    (provenance.httpStatus !== undefined
      ? readIntegrationHttpProblem(provenance.apiProblem)?.slug
      : undefined);
  if (slug !== undefined) return `the integration answered ${slug}`;
  return provenance.httpStatus !== undefined
    ? `the API answered ${provenance.httpStatus}`
    : "the integration returned an error";
}

/** A project capability name as the API's own refusal names it, for example `project.integrations.read`. */
const API_CAPABILITY_PATTERN = /\brequires (project(?:\.[a-z][a-z_]{0,63}){2,3})\b/;

/**
 * The capability the API's own refusal names, read from its Problem or native condition `detail`. Only a
 * capability name matching {@link API_CAPABILITY_PATTERN} is taken; no other text of
 * the detail reaches the message.
 */
function readRefusedCapability(apiProblem: unknown): string | undefined {
  if (!isRecord(apiProblem) || typeof apiProblem.detail !== "string") return undefined;
  return API_CAPABILITY_PATTERN.exec(apiProblem.detail.slice(0, 1024))?.[1];
}

/**
 * The message when the API itself refused the run's token (401 or 403, including native tool errors): the
 * integration was never called, so the provider is not named as the one that refused.
 */
function apiTokenRefusalMessage(
  displayName: string,
  toolId: string,
  provenance: { status: number; apiProblem?: unknown },
): string {
  const lead =
    `The Veryfront API refused this workflow run's token for ${toolId} (${displayName}); ` +
    `${displayName} was not called`;
  if (provenance.status === 401) return `${lead}: the API answered 401`;
  const capability = readRefusedCapability(provenance.apiProblem);
  if (capability === undefined) {
    const slug = readIntegrationHttpProblem(provenance.apiProblem)?.slug;
    return `${lead}: the token lacks a permission this call needs (the API answered ${
      slug ?? provenance.status
    })`;
  }
  return `${lead}: the token lacks ${capability}. The person or key that started the run, ` +
    `or the schedule's writer, needs ${capability} in this project.`;
}

type AuthenticationRefusal = "connect" | "reconnect";

/** The connect state one payload reports: its error code, or a connect URL under any code. */
function readAuthenticationRefusal(payload: unknown): AuthenticationRefusal | undefined {
  // The code alone decides, even when the action metadata is incomplete: its
  // message can still carry the single-use connect URL.
  if (!isRecord(payload)) return undefined;
  if (payload.error === "reconnect_required") return "reconnect";
  if (payload.error === "authentication_required") return "connect";
  return readNonBlankText(payload, "connectUrl") !== undefined ||
      readNonBlankText(payload, "connect_url") !== undefined
    ? "connect"
    : undefined;
}

/**
 * The connect state a refused call reports, read from the payloads as the API sent
 * them. Decoding rewrites `error` to a validated condition's slug, so the decoded
 * result alone can hide an authentication refusal.
 */
function readRawAuthenticationRefusal(payloads: unknown[]): AuthenticationRefusal | undefined {
  let refusal: AuthenticationRefusal | undefined;
  for (const payload of payloads) {
    const candidate = readAuthenticationRefusal(payload);
    if (candidate === "reconnect") return candidate;
    refusal ??= candidate;
  }
  return refusal;
}

/** Every payload an MCP tool error can carry an authentication action in. */
function rawToolErrorPayloads(result: Record<string, unknown>, decoded: unknown): unknown[] {
  const payloads: unknown[] = [decoded, result, result.structuredContent];
  if (!Array.isArray(result.content)) return payloads;
  payloads.push(parseJsonText(joinCallToolText(result.content)));
  for (const item of result.content) {
    if (isRecord(item) && typeof item.text === "string") payloads.push(parseJsonText(item.text));
  }
  return payloads;
}

/** A status the workflow step retry policy treats as transient. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status === 500 ||
    status === 502 || status === 503 || status === 504;
}

/** Whether the API turned the request down, so it did not run the tool. */
function isDefiniteRefusal(status: number): boolean {
  // A conflict may be about an earlier request that is still running.
  return status >= 400 && status < 500 && status !== 409 && !isTransientStatus(status);
}

/**
 * The status of an API refusal that came as an MCP error in an HTTP 200 answer. The API can
 * refuse that way before it calls the provider. Only its registered auth conditions
 * identify such a refusal: a provider's own failure arrives in the same shape.
 */
function readApiRefusalStatus(
  slug: string | undefined,
  status: number | undefined,
): 401 | 403 | undefined {
  if (slug === "authorization-denied" && status === 403) return 403;
  if (slug === "authentication-required" && status === 401) return 401;
  return undefined;
}

/** The reported status when the step retry policy never retries it, else 401 or 422. */
function nonRetryableRefusalStatus(
  reportedStatus: number | undefined,
  authentication: AuthenticationRefusal | undefined,
): number {
  if (reportedStatus !== undefined && !isTransientStatus(reportedStatus)) {
    return reportedStatus;
  }
  return authentication === undefined ? 422 : 401;
}

/**
 * Agents read a refused call's error result as the tool output. A workflow tool
 * step has no model to read it, so the call throws with the reason instead.
 */
async function refuseIntegrationToolCall(
  integration: string,
  toolId: string,
  result: unknown,
  context: RemoteIntegrationExecutionContext,
  /** Where the status may come from: the API's own HTTP refusal, or the call's
   * `_meta.condition` after validation. A payload's own fields never set it.
   * `apiProblem` is the API's own non-2xx body or native condition. `rawPayloads` are the
   * payloads as the API sent them, before decoding. */
  provenance: {
    httpStatus?: number;
    conditionStatus?: number;
    conditionSlug?: string;
    apiProblem?: unknown;
    rawPayloads?: unknown[];
  } = {},
): Promise<unknown> {
  if (!context.throwOnRefusal) return result;
  // The connector catalog loads only when a refusal is formatted, never on agent startup.
  const { integrationDisplayName } = await import("./unconnected.ts");
  const displayName = integrationDisplayName(integration);
  // A workflow run has no chat to show a connect card. Its connect URL is a single-use
  // handoff, and the message is persisted in run state, so neither the URL nor the
  // provider's text (which can carry it) reaches the error.
  const authentication = readRawAuthenticationRefusal([
    result,
    ...(provenance.rawPayloads ?? []),
  ]);
  const reportedStatus = provenance.httpStatus ?? provenance.conditionStatus;
  const { httpStatus } = provenance;
  const apiTokenStatus = provenance.conditionSlug === undefined
    ? httpStatus
    : readApiRefusalStatus(provenance.conditionSlug, provenance.conditionStatus);
  if (
    authentication === undefined && (apiTokenStatus === 401 || apiTokenStatus === 403)
  ) {
    throw INTEGRATION_TOOL_CALL_REFUSED.create({
      message: apiTokenRefusalMessage(displayName, toolId, {
        status: apiTokenStatus,
        apiProblem: provenance.apiProblem,
      }),
      status: apiTokenStatus,
    });
  }
  let reason: string;
  if (authentication === "reconnect") {
    reason = `${displayName} needs to be reconnected for this project. ` +
      "Reconnect it in Veryfront Studio, then retry the run.";
  } else if (authentication === "connect") {
    reason = `${displayName} is not connected for this project. ` +
      "Connect it in Veryfront Studio, then retry the run.";
  } else {
    reason = readSafeRefusalReason(provenance);
    if (httpStatus !== undefined && isTransientStatus(httpStatus)) {
      const answered = reason === `the API answered ${httpStatus}` ? "" : `HTTP ${httpStatus}; `;
      reason += ` (${answered}the call was sent and may have run, so it is not retried ` +
        "automatically)";
    }
  }
  // The request was dispatched before any refusal came back, so the tool may have
  // run: neither the API's HTTP status nor a typed condition's (which is never
  // permission to replay a write) may reach the step retry policy as transient.
  throw INTEGRATION_TOOL_CALL_REFUSED.create({
    message: `${displayName} refused ${toolId} for this workflow run: ${reason}`,
    status: nonRetryableRefusalStatus(reportedStatus, authentication),
  });
}

/**
 * How to restore the credential that owns a call made without a usable token. Only
 * a call with no explicit or request-scoped credential falls back to the
 * environment or a stored login, so only that call is told to set them.
 */
function missingApiTokenGuidance(context: RemoteIntegrationExecutionContext): string {
  if (context.hasExplicitCredential) {
    return "the Veryfront API token this run was started with is missing or invalid. " +
      "Restore or reauthenticate that project credential, then retry the run.";
  }
  if (getRuntimeRequestContext() || getEnvironmentConfig().proxyMode) {
    return "the request that started this run carried no valid Veryfront API token. " +
      "Send the request again with a valid project token.";
  }
  return "no Veryfront API token. Set VERYFRONT_API_KEY or run `veryfront login`.";
}

async function callRemoteTool(
  baseUrl: string,
  token: string,
  integration: string,
  toolId: string,
  args: Record<string, unknown>,
  context: RemoteIntegrationExecutionContext,
  credentialKind: IntegrationRequestCredentialKind | undefined,
  onArguments?: (argumentsJson: string) => void,
  catalogApproval = false,
  observer?: IntegrationCallObserver,
): Promise<unknown> {
  const requestScope = createIntegrationRequestSignalScope(context.abortSignal);
  let dispatched = false;
  // Recorded once the request has settled, so a cancelled call stays silent.
  let credentialReceipt: ReturnType<typeof createIntegrationRequestCredentialReceipt> | undefined;
  try {
    const { serialized: serializedBody, argumentsJson } = serializeCallRequest(args, context);
    // The arguments recorded on the run are the ones sent, read once from their snapshot.
    // Recording is queued, never awaited here, so it cannot spend the request's deadline.
    onArguments?.(argumentsJson);
    const projectSlug = resolveRequestProjectSlug(context);
    credentialReceipt = createIntegrationRequestCredentialReceipt(
      credentialKind,
      "call",
      { projectSlug, integration },
      context.abortSignal,
    );
    const resolveRequestUrl = createVeryfrontApiRequestUrlResolver(baseUrl);
    const remoteToolName = `${integration}__${toolId}`;
    const approvedCall = registeredToolCall(remoteToolName);
    const enclosingCall = enclosingToolCall(remoteToolName);
    const requestUrl = resolveRequestUrl(
      `/integration-tools/${encodeURIComponent(remoteToolName)}/run`,
    );
    const request = {
      requestUrl,
      token,
      serializedBody,
      projectSlug,
      signal: requestScope.signal,
      onRequestDispatched: () => {
        dispatched = true;
        credentialReceipt?.markDispatched();
        observer?.onDispatched();
      },
    };
    const response = catalogApproval
      ? await (await import("#veryfront/agent/hosted/child-run-event-writer-token.ts"))
        .dispatchApprovedIntegrationCall(remoteToolName, request)
      : await dispatchIntegrationApiRequest({
        ...request,
        ...(approvedCall ? { registeredToolCall: approvedCall } : {}),
        ...(enclosingCall ? { enclosingToolCall: enclosingCall } : {}),
      });
    // A response proves the request was sent, whatever transport answered it.
    dispatched = true;
    credentialReceipt?.markDispatched();
    observer?.onDispatched();

    if (!response.ok) {
      if (isDefiniteRefusal(response.status)) observer?.onRefused();
      const { text } = await readResponseTextPrefix(
        response,
        MAX_INTEGRATION_API_ERROR_RESPONSE_BYTES,
        requestScope.signal,
        { fatalUtf8: true },
      );
      const apiProblem = parseJsonText(text);
      return await refuseIntegrationToolCall(
        integration,
        toolId,
        { error: "api_error", status: response.status, message: text },
        context,
        { httpStatus: response.status, apiProblem, rawPayloads: [apiProblem] },
      );
    }

    const rawResult = await readBoundedResponseJson(
      response,
      MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
      requestScope.signal,
      "Integration tools API call response",
    );
    // The source text is already bounded, so one string may use the whole response.
    const resultSnapshot = snapshotBoundedParsedJsonValue(
      rawResult,
      MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
    );
    if (!resultSnapshot.success) {
      throw new TypeError(
        "Integration tools API call response exceeds bounded JSON shape limits",
      );
    }
    const result = resultSnapshot.value;

    const decoded = decodeRemoteToolResult(result);
    const rawCondition = isRecord(result) && isRecord(result._meta)
      ? result._meta.condition
      : undefined;
    const condition = readRemoteFailureCondition(rawCondition);
    if (!isRecord(result) || result.isError !== true) return decoded;
    if (readApiRefusalStatus(condition?.slug, condition?.status) !== undefined) {
      observer?.onRefused();
    }
    return await refuseIntegrationToolCall(integration, toolId, decoded, context, {
      conditionStatus: condition?.status,
      conditionSlug: condition?.slug,
      apiProblem: rawCondition,
      rawPayloads: rawToolErrorPayloads(result, decoded),
    });
  } catch (error) {
    throw await fenceDispatchedCallFailure(error, dispatched, integration, toolId, context);
  } finally {
    credentialReceipt?.record();
    requestScope.dispose();
  }
}

/**
 * Whether the signal was aborted by a step timeout rather than by run cancellation.
 * A timed-out attempt may be retried, so a call it already sent must still be fenced.
 */
export function isStepTimeout(signal: AbortSignal | undefined): boolean {
  if (signal?.aborted !== true) return false;
  const reason: unknown = signal.reason;
  // The branded snapshot, not `instanceof`: project code in this realm can replace
  // `VeryfrontError[Symbol.hasInstance]` to hide the timeout and get the call replayed.
  return snapshotVeryfrontError(reason)?.slug === TIMEOUT_ERROR.slug;
}

/**
 * A workflow tool step's call that failed after dispatch (a reset connection, a broken
 * or oversized response) may have run, so it must not reach the step retry policy as a
 * transient error. Refusals, failures before dispatch and cancellation pass through.
 */
async function fenceDispatchedCallFailure(
  error: unknown,
  dispatched: boolean,
  integration: string,
  toolId: string,
  context: RemoteIntegrationExecutionContext,
): Promise<unknown> {
  const timedOut = isStepTimeout(context.abortSignal);
  if (
    !dispatched || !context.throwOnRefusal ||
    (context.abortSignal?.aborted === true && !timedOut) ||
    snapshotVeryfrontError(error)?.slug === INTEGRATION_TOOL_CALL_REFUSED.slug
  ) {
    return error;
  }
  const { integrationDisplayName } = await import("./unconnected.ts");
  return INTEGRATION_TOOL_CALL_REFUSED.create({
    message: `${integrationDisplayName(integration)} did not return a result for ${toolId} ` +
      `${timedOut ? "before the step timed out " : ""}in this workflow run: the call was ` +
      "sent and may have run, so it is not retried automatically",
    status: 422,
    cause: error,
  });
}

/**
 * The error of a tool that ended without its own answer after it sent an integration call.
 * Its status never allows a retry.
 */
export async function createEndedToolError(
  integration: string,
  toolId: string,
  ended: string,
  cause: unknown,
): Promise<Error> {
  const { integrationDisplayName } = await import("./unconnected.ts");
  return INTEGRATION_TOOL_CALL_REFUSED.create({
    message: `${ended} after the tool sent ${toolId} to ${integrationDisplayName(integration)}: ` +
      "the call may have run, so it is not retried automatically",
    status: 422,
    cause,
  });
}

// ---------------------------------------------------------------------------
// Public API — called by agent runtime per-request
// ---------------------------------------------------------------------------

/**
 * Discover integration tools for the current request context.
 *
 * A successful empty catalog returns `status: "ok"`. Request, protocol, and
 * response failures return `status: "unavailable"` so callers do not mistake
 * a failed lookup for a project with no integration tools. The agent runtime
 * memoizes both outcomes for the current run. Direct callers inside a
 * Veryfront request receive the same request-scoped behavior.
 *
 * @beta
 */
export async function getRemoteIntegrationToolDiscovery(
  context?: ToolExecutionContext,
): Promise<RemoteIntegrationToolDiscoveryResult> {
  const host = getHostIntegrationTools();
  if (host) {
    const call = snapshotToolExecutionContext(context, false);
    call.abortSignal?.throwIfAborted();
    if (call.authToken === undefined) return await host.list(call.abortSignal);
  }
  return await getRemoteIntegrationToolDiscoveryWithEvidence(context);
}

/**
 * Discovery that also reports every tool name the API listed, before the active source policy
 * narrows the result. Connection diagnostics need that evidence; it names integrations a
 * restricted source may not see, so it stays out of the public `veryfront/integrations` API.
 *
 * @internal
 */
export async function getRemoteIntegrationToolDiscoveryWithEvidence(
  context?: ToolExecutionContext,
  options?: {
    onDiscoveredToolName?: (name: string) => void;
    /** Called only after credential-backed API discovery succeeds, including an empty catalog. */
    onCatalogDiscovered?: () => void;
  },
): Promise<RemoteIntegrationToolDiscoveryResult> {
  const requestContext = snapshotToolExecutionContext(context, false);
  requestContext.abortSignal?.throwIfAborted();
  const { baseUrl, token, credentialKind } = resolveRequestAuth(requestContext);
  if (!baseUrl || !token) return { status: "ok", tools: [] };

  try {
    // No query parameters: the API then returns the complete list in one response.
    const toolListUrl = createVeryfrontApiRequestUrlResolver(baseUrl)("/integration-tools");
    const projectSlug = resolveRequestProjectSlug(requestContext);
    const credentialReceipt = createIntegrationRequestCredentialReceipt(
      credentialKind,
      "discovery",
      { projectSlug, integration: undefined },
      requestContext.abortSignal,
    );
    const catalog = await getRemoteIntegrationToolCatalog(
      toolListUrl,
      token,
      projectSlug,
      requestContext,
      credentialReceipt.markDispatched,
    );
    credentialReceipt.record();
    if (catalog.status === "unavailable") return catalog;
    options?.onCatalogDiscovered?.();

    // Keep connection evidence before source policy narrows the available tools.
    forEachPrivateArray(catalog.tools, (tool) => options?.onDiscoveredToolName?.(tool.name));
    const sourceIntegrationPolicy = getActiveSourceIntegrationPolicy();
    return {
      status: "ok",
      tools: catalog.tools.filter((def) =>
        sourceIntegrationPolicy === undefined ||
        isIntegrationToolAllowedBySourcePolicy(def.name, sourceIntegrationPolicy)
      ).map((def) => ({
        name: def.name,
        description: def.description,
        parameters: def.inputSchema && Object.keys(def.inputSchema).length > 0
          ? def.inputSchema
          : { type: "object", properties: {} },
        ...(def.registeredMcpServer ? { registeredMcpServer: def.registeredMcpServer } : {}),
        ...(def.discovery ? { discovery: def.discovery } : {}),
      })),
    };
  } catch (err) {
    requestContext.abortSignal?.throwIfAborted();
    logger.error("Failed to fetch remote integration tool definitions", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: "unavailable", reason: "request_failed" };
  }
}

/**
 * Fetch integration tool definitions for the current request context.
 *
 * This compatibility helper returns an empty array for unavailable catalogs.
 * Use `getRemoteIntegrationToolDiscovery` when the caller must distinguish a
 * successful empty catalog from a discovery failure.
 *
 * @beta
 */
export async function getRemoteIntegrationToolDefinitions(
  context?: ToolExecutionContext,
): Promise<ToolDefinition[]> {
  const discovery = await getRemoteIntegrationToolDiscovery(context);
  return discovery.status === "ok" ? discovery.tools : [];
}

/**
 * Check if a tool name looks like a remote integration tool.
 * Integration tools use "integration__tool_id" format (double underscore separator).
 *
 * @beta
 */
export function isRemoteIntegrationTool(toolName: string): boolean {
  return toolName.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH &&
    parseIntegrationToolIdentity(toolName) !== null;
}

/**
 * Run a remote integration tool via the API.
 * Called by workflow and task code. When that code runs inside a run that
 * records its tool calls, the call is recorded on the run as a tool call with
 * its arguments and result; recording never changes the call's outcome.
 * The request, response, and caller-supplied cancellation signal remain
 * bounded for the complete network and response-body lifecycle.
 *
 * @beta
 */
export async function runRemoteIntegrationTool(
  toolName: string,
  args: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<unknown> {
  const host = getHostIntegrationTools();
  if (host) {
    const call = snapshotToolExecutionContext(context, false);
    call.abortSignal?.throwIfAborted();
    // Code that brings a credential of its own does not use the server's.
    if (call.authToken === undefined) {
      return await host.run(toolName, snapshotRemoteToolArguments(args), call.abortSignal);
    }
  }
  return await runObservedIntegrationTool(toolName, args, context);
}

/** What became of one call, for a caller that must know whether it may have run. */
export interface IntegrationCallObserver {
  /** The request was sent. */
  onDispatched(): void;
  /** The API refused the request, so the tool did not run. */
  onRefused(): void;
}

/** `runRemoteIntegrationTool` in the process that sends the request. */
export async function runObservedIntegrationTool(
  toolName: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  observer?: IntegrationCallObserver,
): Promise<unknown> {
  const write = typeof toolName === "string" && toolName.length > 0 &&
      toolName.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH
    ? getActiveCodeToolCallEventWriter()
    : undefined;
  if (!write) {
    return await runRemoteIntegrationToolForAgent(
      toolName,
      args,
      context,
      undefined,
      false,
      observer,
    );
  }
  // The recorder only queues its writes. The call starts in this same turn, so it
  // snapshots its arguments and context before anything awaits, as it does unrecorded.
  const recorder = createCodeToolCallRecorder(write, toolName);
  let result: unknown;
  try {
    result = await runRemoteIntegrationToolForAgent(
      toolName,
      args,
      context,
      recorder.arguments,
      false,
      observer,
    );
  } catch (error) {
    await recorder.fail(error);
    throw error;
  }
  await recorder.settle(result);
  return result;
}

/**
 * Run a remote integration tool via the API without recording it on the run.
 * The agent runtime calls this: its own stream already records each tool call.
 */
export async function runRemoteIntegrationToolForAgent(
  toolName: string,
  args: Record<string, unknown>,
  context?: ToolExecutionContext,
  onArguments?: (argumentsJson: string) => void,
  catalogApproval = false,
  observer?: IntegrationCallObserver,
): Promise<unknown> {
  const requestContext = snapshotToolExecutionContext(context, true);
  requestContext.abortSignal?.throwIfAborted();
  if (typeof toolName !== "string") {
    throw new Error(
      `Remote integration tool "${toolName}" must use the canonical integration__tool_id name`,
    );
  }
  if (toolName.length > MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH) {
    throw new Error(
      `Remote integration tool name must not exceed ${MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH} characters`,
    );
  }

  const identity = parseIntegrationToolIdentity(toolName);
  if (identity === null) {
    throw new Error(
      `Remote integration tool "${toolName}" must use the canonical integration__tool_id name`,
    );
  }

  const sourceIntegrationPolicy = getActiveSourceIntegrationPolicy();
  if (
    sourceIntegrationPolicy !== undefined &&
    !isIntegrationToolAllowedBySourcePolicy(toolName, sourceIntegrationPolicy)
  ) {
    throw new Error(`Tool "${toolName}" is not allowed by the source integration policy`);
  }

  const { baseUrl, token, credentialKind } = resolveRequestAuth(requestContext);
  if (!baseUrl || !token) {
    if (requestContext.throwOnRefusal) {
      const { integrationDisplayName } = await import("./unconnected.ts");
      throw INTEGRATION_TOOL_CALL_REFUSED.create({
        message:
          `${
            integrationDisplayName(identity.integration)
          } ${identity.toolId} did not run for this workflow run: ` +
          missingApiTokenGuidance(requestContext),
        status: 401,
      });
    }
    return { error: "no_api_token", message: "No API token available" };
  }

  return callRemoteTool(
    baseUrl,
    token,
    identity.integration,
    identity.toolId,
    args,
    requestContext,
    credentialKind,
    onArguments,
    catalogApproval,
    observer,
  );
}

/**
 * Deprecated alias of `runRemoteIntegrationTool`.
 *
 * @deprecated Use `runRemoteIntegrationTool`.
 */
export const executeRemoteIntegrationTool: typeof runRemoteIntegrationTool =
  runRemoteIntegrationTool;
