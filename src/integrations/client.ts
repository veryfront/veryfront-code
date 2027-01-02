import { type IntegrationSelectedReadiness, isSelectedReadiness } from "./readiness.ts";
import {
  API_CLIENT_ERROR,
  defineError,
  getAllSlugs,
  getErrorBySlug,
  VeryfrontError,
} from "#veryfront/errors";
import { OutboundRequestBlockedError } from "#veryfront/security/http/outbound-fetch.ts";
import {
  getWorkerEgressFetch,
  WorkerEgressBlockedError,
  WorkerEgressFailedError,
} from "#veryfront/security/sandbox/worker-egress-guard.ts";
import { createVeryfrontApiRequestUrlResolver } from "#veryfront/platform/adapters/veryfront-api-url.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import {
  snapshotBoundedJsonValue,
  snapshotBoundedParsedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { isCanonicalProjectSlug } from "#veryfront/utils/project-identity.ts";
import {
  type EnclosingToolCall,
  enclosingToolCall,
} from "#veryfront/tool/registered-mcp-server.ts";
import { parseIntegrationToolIdentity } from "./source-policy.ts";
import {
  createIntegrationRequestSignalScope,
  discardResponseBody,
  dispatchIntegrationApiRequest,
  isValidIntegrationApiToken,
  readBoundedResponseJson,
} from "./integration-transport.ts";
import {
  type IntegrationFailureCondition,
  type IntegrationHttpProblem,
  readIntegrationFailureCondition,
  readIntegrationHttpProblem,
  readStaleConnectionCondition,
} from "./integration-condition.ts";
import {
  MAX_INTEGRATION_API_ERROR_RESPONSE_BYTES,
  MAX_INTEGRATION_CALL_REQUEST_BYTES,
  MAX_INTEGRATION_PAGINATION_CURSOR_LENGTH,
  MAX_INTEGRATION_PAGINATION_PAGES,
  MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
  MAX_INTEGRATION_TOOL_LIST_RESPONSE_BYTES,
  MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH,
} from "./limits.ts";
import type {
  ConnectionDeletion,
  ConnectionRequestOptions,
  ConnectionStatus,
  ConnectSession,
  CreateConnectSessionOptions,
  IntegrationCallOptions,
  IntegrationCatalogEntry,
  IntegrationClient,
  IntegrationClientConnection,
  IntegrationClientContext,
  IntegrationClientTool,
  IntegrationConnectionWaitOptions,
  IntegrationConnectOptions,
  IntegrationConnectOutcome,
  IntegrationDetails,
  IntegrationJsonObject,
  IntegrationOAuthHandoff,
  IntegrationSelectionOptions,
  IntegrationToolResult,
} from "./client-types.ts";

import { createIntegrationErrorContext } from "./error-context.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { waitForIntegrationConnection } from "./connection-wait.ts";

/** A bounded API failure. Call failures never authorize automatic replay. */
export class IntegrationApiError extends VeryfrontError {
  override readonly name = "IntegrationApiError";
  /** Conservative client replay policy, not a server retryability declaration. */
  readonly retryable = false;
  readonly httpProblem?: IntegrationHttpProblem;
  readonly problem?: IntegrationJsonObject;
  constructor(
    readonly kind:
      | "http"
      | "transport"
      | "egress_blocked"
      | "invalid_response"
      | "project_binding"
      | "unsupported_precondition",
    readonly httpStatus: number | undefined,
    readonly outcomeUnknown: boolean,
    readonly condition?: IntegrationFailureCondition,
    problem?: IntegrationJsonObject,
  ) {
    const httpProblem = readIntegrationHttpProblem(problem);
    const registeredSlug = getAllSlugs().find((slug) => slug === httpProblem?.slug);
    const existing = registeredSlug ? getErrorBySlug(registeredSlug) : API_CLIENT_ERROR;
    const definition = defineError({
      slug: httpProblem?.slug ?? existing.slug,
      category: existing.category,
      status: httpStatus !== undefined && httpStatus >= 400 ? httpStatus : existing.status,
      title: existing.title,
      suggestion: integrationFailureSuggestion(kind, outcomeUnknown, existing),
      ...(existing.exitCode === undefined ? {} : { exitCode: existing.exitCode }),
    });
    super(
      integrationFailureMessage(kind, httpStatus),
      {
        ...definition,
        context: createIntegrationErrorContext({
          kind,
          outcomeUnknown,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(httpProblem ? { httpProblem } : {}),
          ...(condition ? { condition } : {}),
        }),
      },
    );
    this.httpProblem = httpProblem;
    if (problem) Object.defineProperty(this, "problem", { value: problem, enumerable: false });
  }
}

function integrationFailureSuggestion(
  kind: IntegrationApiError["kind"],
  outcomeUnknown: boolean,
  existing: Pick<typeof API_CLIENT_ERROR, "suggestion">,
): string | undefined {
  if (outcomeUnknown) return "Check the provider outcome before retrying this operation";
  if (kind === "unsupported_precondition") {
    return "Use an API deployment that confirms connection-generation precondition support";
  }
  return existing.suggestion;
}

function integrationFailureMessage(
  kind: IntegrationApiError["kind"],
  httpStatus: number | undefined,
): string {
  if (kind === "unsupported_precondition") {
    return "The API did not confirm connection-generation precondition support";
  }
  if (kind === "http") return `Integration API request failed (${httpStatus})`;
  if (kind === "egress_blocked") {
    return "Integration API request was blocked by the outbound egress policy";
  }
  return `Integration API ${kind.replaceAll("_", " ")} failure`;
}

function record(value: unknown): value is IntegrationJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function projectSlug(value: unknown): value is string {
  return typeof value === "string" && isCanonicalProjectSlug(value);
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
}
function uuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
function integrationName(integration: string): string {
  if (!identifier(integration)) throw new TypeError("Integration must be a canonical identifier");
  return integration;
}
function integrationPath(integration: string): string {
  return encodeURIComponent(integrationName(integration));
}
function connectionScope(scope: unknown): "user" | "project" {
  if (scope !== "user" && scope !== "project") {
    throw new TypeError("Connection scope must be user or project");
  }
  return scope;
}
function requireRedirectUri(redirectUri: unknown): string {
  if (typeof redirectUri !== "string") {
    throw new TypeError("OAuth requires an explicit redirect URI");
  }
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new TypeError("OAuth redirect URI must be absolute");
  }
  if (
    redirect.username || redirect.password ||
    !["http:", "https:", "veryfront:"].includes(redirect.protocol)
  ) {
    throw new TypeError("Unsupported OAuth redirect URI");
  }
  return redirectUri;
}
function boundedObject(
  value: unknown,
  responseBytes?: number,
  maxStringBytes?: number,
): IntegrationJsonObject {
  const snapshot = responseBytes === undefined
    ? snapshotBoundedJsonValue(value, maxStringBytes)
    : snapshotBoundedParsedJsonValue(value, responseBytes);
  if (!snapshot.success || !record(snapshot.value)) {
    throw new TypeError("Expected a bounded JSON object without accessors or cycles");
  }
  return snapshot.value;
}
function joinSignals(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  return first && second ? AbortSignal.any([first, second]) : first ?? second;
}
function snapshotContext(input: IntegrationClientContext): IntegrationClientContext {
  if (!record(input)) throw new TypeError("Integration client context must be an object");
  const get = (name: string): unknown => {
    const property = Reflect.getOwnPropertyDescriptor(input, name);
    if (property && !("value" in property)) {
      throw new TypeError("Integration client context requires data properties");
    }
    return property?.value;
  };
  const authToken = get("authToken");
  if (!isValidIntegrationApiToken(authToken)) {
    throw new TypeError("A valid explicit API credential is required");
  }
  // `apiBaseUrl` and `abortSignal` are the names used before 0.1.1296.
  const apiUrl = get("apiUrl") ?? get("apiBaseUrl");
  if (typeof apiUrl !== "string") {
    throw new TypeError("An explicit HTTPS API origin is required");
  }
  requireHostPrivateApiHttps(apiUrl);
  const projectReference = get("projectReference");
  if (!projectSlug(projectReference) && !uuid(projectReference)) {
    throw new TypeError("An explicit project UUID or slug is required");
  }
  const signals = [get("signal"), get("abortSignal")].map((signal) => {
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError("signal must be an AbortSignal");
    }
    return signal;
  });
  const signal = joinSignals(signals[0], signals[1]);
  return Object.freeze({ apiUrl, authToken, projectReference, signal });
}
function parseToolResult(value: unknown): IntegrationToolResult {
  if (
    !record(value) || !Array.isArray(value.content) ||
    value.content.some((item) => !record(item) || typeof item.type !== "string") ||
    (value.structuredContent !== undefined && !record(value.structuredContent)) ||
    (value._meta !== undefined && !record(value._meta)) ||
    (value.isError !== undefined && typeof value.isError !== "boolean")
  ) {
    throw new IntegrationApiError("invalid_response", 200, true);
  }
  return value as IntegrationToolResult;
}
function requireShape<T extends IntegrationJsonObject>(
  value: unknown,
  valid: (item: IntegrationJsonObject) => boolean,
  outcomeUnknown = false,
): T {
  if (!record(value) || !valid(value)) {
    throw new IntegrationApiError("invalid_response", 200, outcomeUnknown);
  }
  return value as T;
}
function nextCursor(page: IntegrationJsonObject, legacyTools: boolean): string | undefined {
  if (page.page_info === undefined && legacyTools && page.total === undefined) return undefined;
  if (!record(page.page_info) || !("next" in page.page_info)) {
    throw new IntegrationApiError("invalid_response", 200, false);
  }
  const next = page.page_info.next;
  if (next === null) return undefined;
  if (
    typeof next !== "string" || next.length === 0 ||
    next.length > MAX_INTEGRATION_PAGINATION_CURSOR_LENGTH
  ) {
    throw new IntegrationApiError("invalid_response", 200, false);
  }
  return next;
}

function validateToolConnectionPrecondition(
  options: IntegrationCallOptions,
  generationPreconditionSupported: boolean,
): void {
  if (options.connectionId !== undefined && !uuid(options.connectionId)) {
    throw new TypeError("connectionId must be a UUID");
  }
  if (options.expectedConnectionGenerationId !== undefined) {
    if (!options.connectionId || !uuid(options.expectedConnectionGenerationId)) {
      throw new TypeError(
        "expectedConnectionGenerationId requires connectionId and both must be UUIDs",
      );
    }
    if (!generationPreconditionSupported) {
      throw new IntegrationApiError("unsupported_precondition", undefined, false);
    }
  }
}

function rememberPaginationCursor(next: string | undefined, seen: Set<string>): void {
  if (next && seen.has(next)) throw new Error("Integration API repeated a pagination cursor");
  if (next) seen.add(next);
}

function assertIntegrationProjectBinding(
  response: Response,
  project: Readonly<{ id: string; slug: string }> | undefined,
  requireProjectBinding: boolean,
  outcomeUnknown: boolean,
): void {
  const effectiveProject = response.headers.get("x-veryfront-project-id");
  if (
    project && ((requireProjectBinding && effectiveProject === null) ||
      (effectiveProject !== null &&
        (!uuid(effectiveProject) || effectiveProject.toLowerCase() !== project.id)))
  ) {
    discardResponseBody(response);
    throw new IntegrationApiError("project_binding", response.status, outcomeUnknown);
  }
}

function throwIntegrationRequestError(
  error: unknown,
  signal: AbortSignal,
  response: Response | undefined,
  outcomeUnknown: boolean,
): never {
  if (error instanceof IntegrationApiError) throw error;
  // Keep the egress policy refusal and dispatch uncertainty distinct.
  if (
    error instanceof OutboundRequestBlockedError ||
    (error instanceof WorkerEgressBlockedError && !(error instanceof WorkerEgressFailedError))
  ) {
    throw new IntegrationApiError("egress_blocked", undefined, outcomeUnknown);
  }
  if (signal.aborted) {
    if (!outcomeUnknown) throw signal.reason;
    throw new IntegrationApiError("transport", response?.status, true);
  }
  throw new IntegrationApiError(
    response ? "invalid_response" : "transport",
    response?.status,
    outcomeUnknown,
  );
}

/**
 * Keep the method names used before 0.1.1296 working for deployed projects. The types no
 * longer declare them.
 */
function withLegacyMethods(client: IntegrationClient): IntegrationClient {
  return Object.freeze({
    ...client,
    discover: client.listIntegrations,
    readiness: client.checkReadiness,
    call: client.runTool,
    async status(...args: Parameters<IntegrationClient["getConnectionStatus"]>) {
      const { connectionId, connectionGenerationId, ...status } = await client.getConnectionStatus(
        ...args,
      );
      // Callers of `status()` read both ID spellings when connected, and neither when not.
      return connectionId && connectionGenerationId
        ? {
          ...status,
          connectionId,
          connectionGenerationId,
          connection_id: connectionId,
          connection_generation_id: connectionGenerationId,
        }
        : status;
    },
  });
}

/**
 * Bind explicit API credentials and an authorized project for catalog, status and tool calls.
 * Requires the API expected-project precondition and effective-project response header contract.
 * This client does not infer consent completion or executable readiness from connected status.
 */
export async function createIntegrationClient(
  input: IntegrationClientContext,
): Promise<IntegrationClient> {
  const context = snapshotContext(input);
  const resolveUrl = createVeryfrontApiRequestUrlResolver(context.apiUrl);
  // Bound only after the authorized project preflight completes.
  let project: Readonly<{ id: string; slug: string }> | undefined = undefined;

  let generationPreconditionSupported = false;

  async function request(path: string, options: {
    body?: string;
    method?: "GET" | "POST" | "DELETE";
    signal?: AbortSignal | undefined;
    execution?: boolean;
    /** A write whose effect is uncertain once dispatched, without tool-call response bounds. */
    mutation?: boolean;
    requireProjectBinding?: boolean;
    capturePreconditions?: boolean;
    requireGenerationPrecondition?: boolean;
    enclosingToolCall?: EnclosingToolCall;
  } = {}): Promise<IntegrationJsonObject> {
    const {
      method = "GET",
      body,
      signal: operationSignal,
      execution: call = false,
      mutation = false,
      requireProjectBinding = false,
    } = options;
    const outcomeUnknown = call || mutation;
    const signal = joinSignals(context.signal, operationSignal);
    signal?.throwIfAborted();
    if (requireProjectBinding && !project) {
      throw new TypeError("Resolve the project before requesting integration tools");
    }
    const scope = createIntegrationRequestSignalScope(signal);
    let response: Response | undefined;
    try {
      response = await dispatchIntegrationApiRequest({
        requestUrl: resolveUrl(path),
        token: context.authToken,
        serializedBody: body,
        ...(options.enclosingToolCall ? { enclosingToolCall: options.enclosingToolCall } : {}),
        projectSlug: project?.slug,
        expectedProjectId: requireProjectBinding ? project?.id : undefined,
        signal: scope.signal,
        method,
        redirect: "error",
        // A project worker reaches the network only through its server.
        fetch: getWorkerEgressFetch(),
      });
      if (!response.ok) {
        let condition: IntegrationFailureCondition | undefined;
        let problem: IntegrationJsonObject | undefined;
        try {
          const error = await readBoundedResponseJson(
            response,
            MAX_INTEGRATION_API_ERROR_RESPONSE_BYTES,
            scope.signal,
            "Integration API error",
          );
          problem = boundedObject(error, MAX_INTEGRATION_API_ERROR_RESPONSE_BYTES);
          condition = readIntegrationFailureCondition(problem) ??
            readStaleConnectionCondition(problem);
        } catch { /* Error body text is not retained in diagnostics. */ }
        throw new IntegrationApiError(
          "http",
          response.status,
          outcomeUnknown && (response.status >= 500 || response.status === 408 ||
            readIntegrationHttpProblem(problem)?.slug === "integration-execution-outcome-unknown"),
          condition,
          problem,
        );
      }
      assertIntegrationProjectBinding(response, project, requireProjectBinding, outcomeUnknown);
      const advertised = response.headers.get("x-veryfront-tool-preconditions")?.split(",")
        .map((value) => value.trim()).includes("connection_generation_id") ?? false;
      if (options.capturePreconditions) generationPreconditionSupported = advertised;
      if (options.requireGenerationPrecondition && !advertised) {
        discardResponseBody(response);
        throw new IntegrationApiError("unsupported_precondition", response.status, outcomeUnknown);
      }
      const value = await readBoundedResponseJson(
        response,
        call ? MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES : MAX_INTEGRATION_TOOL_LIST_RESPONSE_BYTES,
        scope.signal,
        "Integration API response",
      );
      return boundedObject(
        value,
        call ? MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES : MAX_INTEGRATION_TOOL_LIST_RESPONSE_BYTES,
      );
    } catch (error) {
      throwIntegrationRequestError(error, scope.signal, response, outcomeUnknown);
    } finally {
      scope.dispose();
    }
  }

  const resolved = await request(
    `/projects/${encodeURIComponent(context.projectReference)}`,
  );
  if (
    !uuid(resolved.id) || !projectSlug(resolved.slug) ||
    (uuid(context.projectReference)
      ? context.projectReference.toLowerCase() !== resolved.id.toLowerCase()
      : context.projectReference !== resolved.slug)
  ) {
    throw new TypeError("API returned a different or invalid project identity");
  }
  const selectedProject = Object.freeze({ id: resolved.id.toLowerCase(), slug: resolved.slug });
  project = selectedProject;
  // Accessible project detail alone does not establish a token's tool binding.
  // The read-only discovery handler publishes the same authoritative project
  // selection used by calls, including project-bound credential precedence.
  const binding = await request("/integration-tools?limit=1", {
    method: "GET",
    capturePreconditions: true,
    requireProjectBinding: true,
  });
  if (!Array.isArray(binding.tools)) throw new IntegrationApiError("invalid_response", 200, false);

  async function* pages<T extends IntegrationJsonObject>(
    path: string,
    key: "data" | "tools",
    query: Record<string, string>,
    valid: (item: IntegrationJsonObject) => boolean,
    operationSignal?: AbortSignal,
  ): AsyncIterable<T> {
    const scope = createIntegrationRequestSignalScope(
      joinSignals(context.signal, operationSignal),
    );
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pageCount = 0;
    try {
      do {
        scope.signal.throwIfAborted();
        if (++pageCount > MAX_INTEGRATION_PAGINATION_PAGES) {
          throw new RangeError("Integration pagination exceeded its page limit");
        }
        const params = new URLSearchParams({
          ...query,
          limit: "100",
          ...(cursor ? { cursor } : {}),
        });
        const page = await request(`${path}?${params}`, {
          // Every paginated endpoint used by this client is an audited GET route.
          method: "GET",
          signal: scope.signal,
          requireProjectBinding: key === "tools",
        });
        if (!Array.isArray(page[key])) {
          throw new IntegrationApiError("invalid_response", 200, false);
        }
        const next = nextCursor(page, key === "tools");
        rememberPaginationCursor(next, seen);
        for (const item of page[key]) {
          scope.signal.throwIfAborted();
          yield requireShape<T>(item, valid);
        }
        cursor = next;
      } while (cursor);
    } finally {
      scope.dispose();
    }
  }

  /** Validate a connect session: a one-time link to this API's start-connection route. */
  function readConnectSession(
    result: IntegrationJsonObject,
    integration: string,
  ): { sessionToken: string; connectUrl: string; expiresAt: string } {
    const expires = typeof result.expires_at === "string"
      ? Date.parse(result.expires_at)
      : Number.NaN;
    let connectUrl: URL;
    try {
      connectUrl = new URL(
        typeof result.connect_url === "string" ? resolveUrl(result.connect_url) : "",
      );
    } catch {
      throw new IntegrationApiError("invalid_response", 200, false);
    }
    const expectedUrl = new URL(resolveUrl(`/oauth/connect/${integrationPath(integration)}`));
    if (
      typeof result.session_token !== "string" || !/^[a-f0-9]{64}$/i.test(result.session_token) ||
      connectUrl.pathname !== expectedUrl.pathname || connectUrl.username ||
      connectUrl.password || connectUrl.hash ||
      connectUrl.searchParams.getAll("session_token").length !== 1 ||
      connectUrl.searchParams.get("session_token") !== result.session_token ||
      !Number.isFinite(expires) || new Date(expires).toISOString() !== result.expires_at
    ) {
      throw new IntegrationApiError("invalid_response", 200, false);
    }
    return {
      sessionToken: result.session_token,
      connectUrl: connectUrl.toString(),
      expiresAt: result.expires_at as string,
    };
  }

  function integrationResourcePath(name: string): string {
    return `/projects/${encodeURIComponent(selectedProject.id)}/integrations/${
      integrationPath(name)
    }`;
  }

  async function getDetails(
    integration: string,
    signal?: AbortSignal,
  ): Promise<IntegrationDetails> {
    return requireShape<IntegrationDetails>(
      await request(`/integrations/${integrationPath(integration)}`, { signal }),
      (item) =>
        item.name === integration && record(item.auth) && record(item.credential_requirement),
    );
  }

  const client: IntegrationClient = Object.freeze({
    project: selectedProject,
    listIntegrations(options: Parameters<IntegrationClient["listIntegrations"]>[0] = {}) {
      return pages<IntegrationCatalogEntry>(
        "/integrations",
        "data",
        {
          sort_by: "name",
          sort_order: options.sortOrder ?? "asc",
          ...(options.search ? { search: options.search } : {}),
          ...(options.category ? { category: options.category } : {}),
        },
        (item) =>
          identifier(item.name) && typeof item.display_name === "string" &&
          typeof item.description === "string" && typeof item.auth_type === "string",
      );
    },
    getIntegration: getDetails,
    async checkReadiness(
      toolName: string,
      options: IntegrationSelectionOptions = {},
    ): Promise<IntegrationSelectedReadiness> {
      const { connectionId, expectedConnectionGenerationId } = options;
      const identity =
        typeof toolName === "string" && toolName.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH
          ? parseIntegrationToolIdentity(toolName)
          : null;
      if (!identity) {
        throw new TypeError("Tool name must use canonical integration__tool_id format");
      }
      if (connectionId !== undefined && !uuid(connectionId)) {
        throw new TypeError("connectionId must be a UUID");
      }
      if (
        expectedConnectionGenerationId !== undefined &&
        (!connectionId || !uuid(expectedConnectionGenerationId))
      ) {
        throw new TypeError(
          "expectedConnectionGenerationId requires connectionId and both must be UUIDs",
        );
      }
      const params = new URLSearchParams({
        tool_name: toolName,
        ...(connectionId ? { connection_id: connectionId } : {}),
        ...(expectedConnectionGenerationId
          ? { expected_connection_generation_id: expectedConnectionGenerationId }
          : {}),
      });
      const body = await request(
        `/projects/${selectedProject.id}/integrations/${
          encodeURIComponent(identity.integration)
        }/readiness?${params}`,
        { signal: readSignal(options) },
      );
      // The readiness route returns the readiness object itself, with no wrapper key.
      const value: unknown = body;
      if (
        !isSelectedReadiness(value, {
          projectId: selectedProject.id,
          integration: identity.integration,
          toolName,
          ...(connectionId ? { connectionId: connectionId } : {}),
          ...(expectedConnectionGenerationId ? { generation: expectedConnectionGenerationId } : {}),
        })
      ) throw new IntegrationApiError("invalid_response", 200, false);
      return value;
    },
    async connect(
      integration: string,
      options: IntegrationConnectOptions = {},
    ): Promise<IntegrationConnectOutcome> {
      const scope = options.scope ?? "user";
      if (scope !== "user" && scope !== "project") {
        throw new TypeError("Connection scope must be user or project");
      }
      const signal = joinSignals(context.signal, readSignal(options));
      signal?.throwIfAborted();
      const details = await getDetails(integration, signal);
      signal?.throwIfAborted();
      const mode = details.credential_requirement.mode;
      if (mode !== "oauth_connection") {
        return {
          status: mode === "project_credentials" ? "setup_required" : "unsupported_auth",
          integration,
          details,
        };
      }
      const redirectUri = typeof options.redirectUri === "function"
        ? await options.redirectUri()
        : options.redirectUri;
      signal?.throwIfAborted();
      const session = await client.createConnectSession(integration, {
        scope,
        redirectUri: requireRedirectUri(redirectUri),
        ...(signal ? { signal } : {}),
      });
      const handoff: IntegrationOAuthHandoff = {
        status: "oauth_handoff",
        integration,
        projectId: selectedProject.id,
        scope,
        connectUrl: session.connectUrl,
        expiresAt: session.expiresAt,
      };
      Object.defineProperty(handoff, "connectUrl", { enumerable: false });
      return Object.freeze(handoff);
    },
    listTools(integration: string, options: { name?: string; order?: "asc" | "desc" } = {}) {
      return pages<IntegrationClientTool>(
        "/integration-tools",
        "tools",
        {
          integration: integrationName(integration),
          sort_by: "name",
          sort_order: options.order ?? "asc",
          ...(options.name ? { name: options.name } : {}),
        },
        (item) =>
          typeof item.name === "string" && item.name.startsWith(`${integration}__`) &&
          parseIntegrationToolIdentity(item.name) !== null &&
          typeof item.description === "string" && record(item.inputSchema),
      );
    },
    listConnections(
      integration: string,
      options: NonNullable<Parameters<IntegrationClient["listConnections"]>[1]> = {},
    ) {
      return pages<IntegrationClientConnection>(
        `/projects/${encodeURIComponent(selectedProject.id)}/connections`,
        "data",
        {
          integration: integrationName(integration),
          sort_by: "created_at",
          sort_order: "asc",
          ...(options.status !== undefined ? { status: options.status } : {}),
          ...(options.search !== undefined ? { search: options.search } : {}),
        },
        (item) =>
          uuid(item.id) && uuid(item.connection_generation_id) &&
          item.integration === integration && (item.scope === "user" || item.scope === "project") &&
          typeof item.status === "string" &&
          ["connected", "expired", "disconnected"].includes(item.status),
        readSignal(options),
      );
    },
    async createConnectSession(
      name: string,
      options: CreateConnectSessionOptions,
    ): Promise<ConnectSession> {
      const path = `${integrationResourcePath(name)}/connect-sessions`;
      const scope = connectionScope(options?.scope);
      const body = JSON.stringify({
        scope,
        redirect_uri: requireRedirectUri(options.redirectUri),
      });
      if (new TextEncoder().encode(body).byteLength > MAX_INTEGRATION_CALL_REQUEST_BYTES) {
        throw new RangeError("Integration connect request exceeds the byte limit");
      }
      const result = await request(path, {
        method: "POST",
        body,
        signal: readSignal(options),
      });
      const session = readConnectSession(result, name);
      const value: ConnectSession = { ...session };
      Object.defineProperty(value, "sessionToken", { enumerable: false });
      Object.defineProperty(value, "connectUrl", { enumerable: false });
      return Object.freeze(value);
    },
    async getConnectionStatus(
      name: string,
      scope: "user" | "project",
      options: ConnectionRequestOptions = {},
    ): Promise<ConnectionStatus> {
      const path = `${integrationResourcePath(name)}/connection-status`;
      const params = new URLSearchParams({ scope: connectionScope(scope) });
      const status = requireShape(
        await request(`${path}?${params}`, { signal: readSignal(options) }),
        (item) =>
          typeof item.connected === "boolean" && item.integration === name &&
          item.scope === scope &&
          (item.connected
            ? uuid(item.connection_id) && uuid(item.connection_generation_id)
            : item.connection_id === null && item.connection_generation_id === null),
      );
      return Object.freeze({
        integration: name,
        scope,
        connected: status.connected as boolean,
        connectionId: status.connection_id as string | null,
        connectionGenerationId: status.connection_generation_id as string | null,
      });
    },
    async deleteConnection(
      name: string,
      connectionId: string,
      scope: "user" | "project",
      options: ConnectionRequestOptions = {},
    ): Promise<ConnectionDeletion> {
      const path = `${integrationResourcePath(name)}/connections`;
      if (!uuid(connectionId)) throw new TypeError("connectionId must be a UUID");
      const params = new URLSearchParams({ scope: connectionScope(scope) });
      const deletion = requireShape(
        await request(`${path}/${encodeURIComponent(connectionId)}?${params}`, {
          method: "DELETE",
          signal: readSignal(options),
          mutation: true,
        }),
        // The acknowledgement names no connection: ok confirms the delete of this one.
        (item) => item.ok === true && typeof item.provider_revoked === "boolean",
        true,
      );
      return Object.freeze({
        id: connectionId,
        status: "deleted" as const,
        providerRevoked: deletion.provider_revoked as boolean,
      });
    },
    async runTool(
      toolName: string,
      args: Record<string, unknown>,
      options: IntegrationCallOptions = {},
    ) {
      const identity =
        typeof toolName === "string" && toolName.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH
          ? parseIntegrationToolIdentity(toolName)
          : null;
      if (!identity) {
        throw new TypeError("Tool name must use canonical integration__tool_id format");
      }
      validateToolConnectionPrecondition(options, generationPreconditionSupported);
      const signal = joinSignals(context.signal, readSignal(options));
      signal?.throwIfAborted();
      const body = JSON.stringify({
        arguments: boundedObject(args, undefined, MAX_INTEGRATION_CALL_REQUEST_BYTES),
        ...(options.connectionId !== undefined ? { connection_id: options.connectionId } : {}),
        ...(options.expectedConnectionGenerationId !== undefined
          ? { expected_connection_generation_id: options.expectedConnectionGenerationId }
          : {}),
      });
      if (new TextEncoder().encode(body).byteLength > MAX_INTEGRATION_CALL_REQUEST_BYTES) {
        throw new RangeError("Integration call request exceeds the byte limit");
      }
      const qualifiedToolName = `${identity.integration}__${identity.toolId}`;
      const enclosingCall = enclosingToolCall(qualifiedToolName);
      const result = parseToolResult(
        await request(
          `/integration-tools/${encodeURIComponent(qualifiedToolName)}/run`,
          {
            method: "POST",
            body,
            signal,
            execution: true,
            requireProjectBinding: true,
            requireGenerationPrecondition: options.expectedConnectionGenerationId !== undefined,
            ...(enclosingCall ? { enclosingToolCall: enclosingCall } : {}),
          },
        ),
      );
      if (result.isError === true) {
        const condition = readIntegrationFailureCondition(result._meta?.condition);
        return { status: "tool_error" as const, result, ...(condition ? { condition } : {}) };
      }
      return { status: "success" as const, result };
    },
    waitForConnection(integration: string, options: IntegrationConnectionWaitOptions) {
      return waitForIntegrationConnection(client, integration, {
        ...options,
        signal: joinSignals(context.signal, readSignal(options)),
      });
    },
  });
  return withLegacyMethods(client);
}
