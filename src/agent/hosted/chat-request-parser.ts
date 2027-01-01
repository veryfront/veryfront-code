import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { authorizeHostedTaskInput } from "./task-input.ts";
import {
  encodeHostedTaskInput,
  type HostedTaskInput,
  resolveHostedTaskInput,
} from "./task-input.ts";
import { registerHostedPlatformDependencyRequest } from "./platform-dependency-credential.ts";
import {
  registerHostedTerminalCredential,
  RUN_TERMINAL_TOKEN_HEADER,
} from "./terminal-credential.ts";
import { registerHostedAgentPauseCredential } from "./manual-pause-credential.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isResponseLike } from "#veryfront/agent/service/response-like.ts";
import type {
  ChatRequestContext,
  ChatRuntimeOverrides,
  ChatToolPartState,
  ChatUiMessage,
  ChatUiMessagePart,
  ChatUiMessageRole,
  DurableRootRunDescriptor,
} from "#veryfront/chat/types.ts";
import { stringifyUnknown } from "#veryfront/chat/conversation.ts";
import {
  buildHostedChatRequestInputFromRuntimeAgentInvocation,
  getHostedChatRequestSchema,
  type HostedChatRequest,
} from "./chat-request.ts";
import {
  type RuntimeAgentRunInvocation,
  type RuntimeAgentSourceContext,
  safeParseRuntimeAgentRunInvocationValue,
} from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import type { RuntimeAgentMarkdownDefinition } from "../runtime/agent-definition.ts";
import type { ToolExposureCheckpoint } from "../runtime/tool-exposure.ts";
import { getServerResolvedToolExposureCheckpoint } from "./tool-exposure-checkpoint.ts";
import {
  isRequestBodyTooLargeError,
  readBodyWithLimit,
} from "#veryfront/security/input-validation/limits.ts";
import { DEFAULT_MAX_BODY_SIZE_BYTES } from "#veryfront/utils/constants/index.ts";
import {
  type HostedRuntimeSourceBindingError,
  type HostedRuntimeSourceIdentity,
  verifyHostedRuntimeSourceBinding,
} from "./runtime-source-binding.ts";
import { getHostedChatUiToolIdentity } from "./chat-request-tool-part.ts";
import { registerHostedRunEventWriterToken } from "./child-run-event-writer-token.ts";
import { registerHostedInferenceCredential } from "./inference-credential.ts";
import {
  DELEGATED_USER_TOKEN_HEADER,
  registerHostedDelegatedUserCredential,
  requireDelegatedUserToken,
} from "./delegated-user-credential.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import {
  INGRESS_DELEGATED_USER_TOKEN_HEADER,
  INGRESS_INFERENCE_TOKEN_HEADER,
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_STOP_TOKEN_HEADER,
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  readIngressCredential,
  readInvocationIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { assertNativeBodyProcessing } from "#veryfront/security/http/native-body-processing.ts";
import {
  MAX_GRANTED_INTEGRATION_TOOL_NAMES,
  MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH,
} from "../../integrations/limits.ts";
import { parseIntegrationToolIdentity } from "../../integrations/source-policy.ts";
import {
  type HostedServiceRunEventAppendTokenVerification as RunEventAppendTokenVerification,
  toRunEventAppendTokenResult,
} from "../service/auth.ts";

const IntrinsicReflectApply = Reflect.apply;
const RegExpExec = RegExp.prototype.exec;
const ObjectCreate = Object.create;
const JsonParse = JSON.parse;
const NumberIsFinite = Number.isFinite;
const RequestHeadersGetter = resolveInheritedGetter(Request.prototype, "headers");
const HeadersGet = Headers.prototype.get;
const StringTrim = String.prototype.trim;
const StringToLowerCase = String.prototype.toLowerCase;

function readRequestHeaderRaw(request: Request, name: string): string | undefined {
  const lowerName = IntrinsicReflectApply(StringToLowerCase, name, []) as string;
  if (
    lowerName === INGRESS_INFERENCE_TOKEN_HEADER || lowerName === INGRESS_RUN_EVENT_TOKEN_HEADER ||
    lowerName === INGRESS_RUN_TERMINAL_TOKEN_HEADER ||
    lowerName === INGRESS_DELEGATED_USER_TOKEN_HEADER
  ) {
    // The runtime takes these credentials off the request at ingress.
    return readIngressCredential(request, lowerName) ?? undefined;
  }
  if (!RequestHeadersGetter) throw new TypeError("Request headers accessor is unavailable");
  const headers = IntrinsicReflectApply(RequestHeadersGetter, request, []) as Headers;
  const value = IntrinsicReflectApply(HeadersGet, headers, [name]) as string | null;
  return value ?? undefined;
}

function readRequestHeader(request: Request, name: string): string | undefined {
  const value = readRequestHeaderRaw(request, name);
  if (value === undefined) return undefined;
  return IntrinsicReflectApply(StringTrim, value, []) as string;
}

/**
 * Reads and validates the inference token header with the same visible-ASCII
 * and byte-size checks `credentials.inferenceAuthToken` gets from its Zod
 * schema on the runtime-invocation path (`inferenceCredential()` in
 * `agent-invocation-contract.ts`). Without this, a malformed or oversized
 * header value is accepted and bound here, then only fails later inside
 * `requireInferenceProviderCredential` at the point the credential is
 * actually used -- potentially after the run has already been durably
 * accepted.
 *
 * Reads the raw, untrimmed value: trimming first would let edge whitespace
 * (including non-ASCII whitespace such as U+00A0) silently disappear before
 * the visible-ASCII check runs, turning a malformed header into a validated
 * one instead of a 400.
 */
function readInferenceTokenHeader(request: Request): string | undefined | Response {
  const value = readRequestHeaderRaw(request, INFERENCE_TOKEN_HEADER);
  if (value === undefined) return undefined;
  try {
    return requireInferenceProviderCredential(value, "Inference token header");
  } catch (error) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid request",
      validationMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Reads and validates the delegated user token header. Like the inference
 * header it is read raw, so edge whitespace fails the visible-ASCII check
 * instead of disappearing, and a malformed value is a 400 here rather than a
 * failure at the first delegated API call.
 */
function readDelegatedUserTokenHeader(request: Request): string | undefined | Response {
  const value = readRequestHeaderRaw(request, DELEGATED_USER_TOKEN_HEADER);
  if (value === undefined) return undefined;
  try {
    return requireDelegatedUserToken(value);
  } catch (error) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid request",
      validationMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Internal control-plane credential for exact-run durable event appends. */
export const RUN_EVENT_APPEND_TOKEN_HEADER = "X-Veryfront-Run-Event-Token";
/** Internal control-plane credential for managed inference on legacy chat dispatches. */
export const INFERENCE_TOKEN_HEADER = "X-Veryfront-Inference-Token";

/** Public API contract for hosted chat request principal. */
export type HostedChatRequestPrincipal = {
  userId: string;
  authToken: string;
};

/** Error shape for hosted chat project access. */
export type HostedChatProjectAccessError = {
  errorCode: string;
  message: string;
  statusCode: number;
};

/** Result returned from hosted chat project access. */
export type HostedChatProjectAccessResult =
  | { success: true; projectSlug?: string }
  | { success: false; error: HostedChatProjectAccessError };

/**
 * Request payload for parsed hosted chat.
 *
 * Verified run-event credentials remain in process-private ingress state and
 * are never exposed on this application-facing request value.
 */
export type ParsedHostedChatRequest = {
  agentId: string | undefined;
  userId: string;
  authToken: string;
  /** True only after a server envelope credential is verified and bound to this run. */
  serverEnvelopeVerified?: true;
  /** Accepted input checked against signed host scope before application I/O. */
  serverResolvedTaskInput?: HostedTaskInput;
  serverResolvedRootRunId?: string;
  /**
   * The project a request with no current project (an account chat) runs in, set
   * only after its writer token verified for that project and run. Run
   * credentials bind to it; it never becomes the request's project.
   */
  serverResolvedRunProjectId?: string;
  /**
   * Provider-native replay state resolved by the server outside forwardedProps
   * so large opaque provider blocks do not consume the public forwardedProps budget.
   * Ignored unless `serverEnvelopeVerified` is true.
   */
  serverResolvedProviderReplayCheckpoints?: unknown;
  /** Grant only after replay contents match immutable run/input-response evidence or a pre-edit host-authored digest. Editable row IDs or parts alone do not prove origin; edited replacements lose the grant. */
  serverResolvedTrustedHostedHistoryMessageIds?: readonly string[];
  /**
   * Exact pending invocation bound to a verified envelope or signed replay digest.
   * @internal
   */
  serverResolvedResumeToolCall?: RuntimeAgentRunInvocation["resumeToolCall"];
  /**
   * Tool exposure checkpoint from forwardedProps whose exact value matches the
   * digest carried by the verified run-event token. Set only on paths whose
   * request body is otherwise untrusted.
   * @internal
   */
  serverResolvedToolExposureCheckpoint?: ToolExposureCheckpoint;
  /**
   * Integration tools the control plane resolved for this run, taken from the
   * verified run-event token rather than the request body. Absent unless a
   * token verified, so a forged body can never introduce it.
   */
  serverResolvedIntegrationToolNames?: readonly string[];
  messages: ChatUiMessage[];
  validatedContext: ChatRequestContext;
  projectId: string | null;
  projectSlug?: string;
  conversationId: string | undefined;
  parentRunId: string | undefined;
  upstreamParentConversationId: string | undefined;
  upstreamParentRunId: string | undefined;
  spawnedFromToolCallId: string | undefined;
  /** Durable task identity supplied only by a signed runtime invocation. */
  taskId?: string;
  model: string | undefined;
  allowDelegation: boolean | undefined;
  forwardedProps: HostedChatRequest["forwardedProps"];
  runtimeOverrides: ChatRuntimeOverrides | undefined;
  durableRootRun: DurableRootRunDescriptor | undefined;
  persistLatestUserMessageBeforeDurableRun: boolean;
  agentConfig?: RuntimeAgentMarkdownDefinition;
};

/** Options accepted by parse hosted chat request. */
export type ParseHostedChatRequestOptions = {
  /** Verify the exact project and run before reading terminal identity claims. */
  verifyRunTerminalToken?: (
    input: { token: string; projectId: string; runId: string },
  ) => Promise<boolean>;
  authenticate: (request: Request) => Promise<HostedChatRequestPrincipal | Response>;
  verifyProjectAccess?: (input: {
    projectId: string;
    authToken: string;
  }) => Promise<HostedChatProjectAccessResult>;
  verifyRunEventAppendToken?: (input: {
    token: string;
    projectId: string;
    runId: string;
    agentId?: string;
  }) => Promise<RunEventAppendTokenVerification>;
};

/** Options accepted when parsing a signed control-plane runtime invocation. */
export type ParseRuntimeAgentRunInvocationHostedChatRequestOptions =
  & ParseHostedChatRequestOptions
  & {
    runtimeSource: HostedRuntimeSourceIdentity | undefined;
    /**
     * Service-owned policy for adapters that resolve an immutable or branch
     * source per invocation instead of serving one process-wide snapshot.
     */
    verifyRuntimeSourceBinding?: (
      requestedSource: RuntimeAgentSourceContext,
    ) =>
      | HostedRuntimeSourceBindingError
      | undefined
      | Promise<HostedRuntimeSourceBindingError | undefined>;
  };

/**
 * A parsed body in a null-prototype record. Resolving a promise with the record
 * reads `then` from the record only, not from the parsed value's prototypes.
 */
interface ParsedRequestJson {
  readonly value: unknown;
}

function parsedRequestJson(value: unknown): ParsedRequestJson {
  const record = ObjectCreate(null) as { value: unknown };
  record.value = value;
  return record;
}

async function parseRequestJson(
  request: Request,
  maxBodySizeBytes: number,
): Promise<ParsedRequestJson | Response> {
  let body: string;
  try {
    body = await readBodyWithLimit(request, maxBodySizeBytes);
  } catch (error) {
    if (isRequestBodyTooLargeError(error)) {
      return Response.json(
        {
          errorCode: "REQUEST_TOO_LARGE",
          message: `Request body exceeds ${maxBodySizeBytes} bytes`,
        },
        { status: 413 },
      );
    }
    return parsedRequestJson(null);
  }
  try {
    return parsedRequestJson(IntrinsicReflectApply(JsonParse, JSON, [body, (
      _key: string,
      value: unknown,
    ) => {
      // JSON overflow must not authenticate as null when the replay digest is serialized.
      if (typeof value === "number" && !NumberIsFinite(value)) {
        throw new TypeError("JSON numbers must be finite");
      }
      return value;
    }]));
  } catch {
    return parsedRequestJson(null);
  }
}

function createValidationErrorResponse(input: {
  messagePrefix: string;
  validationMessage: string;
}): Response {
  return Response.json(
    {
      errorCode: "VALIDATION_ERROR",
      message: `${input.messagePrefix}: ${input.validationMessage}`,
    },
    { status: 400 },
  );
}

async function verifyUntrustedResumeToolCall(
  resumeToolCall: ParsedHostedChatRequest["serverResolvedResumeToolCall"],
  verification: ReturnType<typeof toRunEventAppendTokenResult>,
): Promise<ParsedHostedChatRequest["serverResolvedResumeToolCall"] | Response> {
  let signedResumeToolCallSha256: unknown;
  try {
    signedResumeToolCallSha256 = readOwnDataProperty(
      verification,
      "resumeToolCallSha256",
      "Writer verification",
      false,
    );
  } catch {
    return Response.json({ errorCode: "INVALID_RESUME_TOOL_CALL" }, { status: 403 });
  }
  if (resumeToolCall || signedResumeToolCallSha256 !== undefined) {
    const digest = resumeToolCall
      ? await computeHash(privateJsonStringify({
        id: resumeToolCall.id,
        name: resumeToolCall.name,
        input: resumeToolCall.input,
      }))
      : undefined;
    if (
      !digest || typeof signedResumeToolCallSha256 !== "string" ||
      digest !== signedResumeToolCallSha256
    ) {
      return Response.json({ errorCode: "INVALID_RESUME_TOOL_CALL" }, { status: 403 });
    }
    return resumeToolCall;
  }
  return undefined;
}

async function verifyUntrustedToolExposureCheckpoint(
  parsedRequest: ParsedHostedChatRequest,
  verification: ReturnType<typeof toRunEventAppendTokenResult>,
): Promise<ToolExposureCheckpoint | undefined | Response> {
  let signedToolExposureCheckpointSha256: unknown;
  try {
    signedToolExposureCheckpointSha256 = readOwnDataProperty(
      verification,
      "toolExposureCheckpointSha256",
      "Writer verification",
      false,
    );
  } catch {
    return Response.json({ errorCode: "INVALID_TOOL_EXPOSURE_CHECKPOINT" }, { status: 403 });
  }
  if (signedToolExposureCheckpointSha256 !== undefined) {
    const checkpoint = getServerResolvedToolExposureCheckpoint(
      parsedRequest.forwardedProps,
      true,
    );
    const digest = checkpoint ? await computeToolExposureCheckpointSha256(checkpoint) : undefined;
    if (
      !digest || typeof signedToolExposureCheckpointSha256 !== "string" ||
      digest !== signedToolExposureCheckpointSha256
    ) {
      return Response.json({ errorCode: "INVALID_TOOL_EXPOSURE_CHECKPOINT" }, { status: 403 });
    }
    return checkpoint;
  }
  return undefined;
}

function withoutVerifiedWriterToken(
  parsedRequest: ParsedHostedChatRequest,
  trustServerEnvelope: boolean,
): ParsedHostedChatRequest | Response {
  const hasLegacyReplayState = isRecord(parsedRequest.forwardedProps) &&
    Object.hasOwn(
      parsedRequest.forwardedProps,
      "serverResolvedProviderReplayCheckpoints",
    );
  if (
    trustServerEnvelope &&
    (Object.hasOwn(parsedRequest, "serverResolvedProviderReplayCheckpoints") ||
      Object.hasOwn(parsedRequest, "serverResolvedTrustedHostedHistoryMessageIds") ||
      hasLegacyReplayState)
  ) {
    return Response.json(
      { errorCode: "INVALID_RUN_EVENT_APPEND_TOKEN" },
      { status: 403 },
    );
  }
  return {
    ...stripUnverifiedServerResolvedRequestState(parsedRequest),
    forwardedProps: stripUnverifiedServerResolvedForwardedProps(
      parsedRequest.forwardedProps,
    ),
  };
}

async function verifyPresentedWriterToken(
  token: string,
  parsedRequest: ParsedHostedChatRequest,
  projectId: string | null,
  runId: string | undefined,
  verifyRunEventAppendToken: ParseHostedChatRequestOptions["verifyRunEventAppendToken"],
) {
  return projectId && runId && verifyRunEventAppendToken
    ? toRunEventAppendTokenResult(
      await verifyRunEventAppendToken({
        token,
        projectId,
        runId,
        ...(parsedRequest.agentId ? { agentId: parsedRequest.agentId } : {}),
      }),
    )
    : { verified: false };
}

function isValidVerifiedRootRunId(rootRunId: unknown): rootRunId is string | undefined {
  return rootRunId === undefined ||
    (typeof rootRunId === "string" &&
      IntrinsicReflectApply(RegExpExec, /^[a-zA-Z0-9_-]{1,128}$/, [rootRunId]) !== null);
}

/**
 * The project a presented writer token must be bound to. A request with a
 * current project verifies against it, and a run project that names another
 * one refuses. A request with no current project (an account chat) verifies
 * against the run's own project, which the token itself binds, so a forged run
 * project never verifies. The request keeps no current project either way.
 */
function resolveWriterTokenProjectId(parsedRequest: ParsedHostedChatRequest): string | null {
  const runProjectId = parsedRequest.durableRootRun?.projectId;
  if (parsedRequest.projectId) {
    return runProjectId === undefined || runProjectId === parsedRequest.projectId
      ? parsedRequest.projectId
      : null;
  }
  return runProjectId ?? null;
}

async function withVerifiedRunEventAppendToken(
  request: Request,
  parsedRequest: ParsedHostedChatRequest,
  verifyRunEventAppendToken: ParseHostedChatRequestOptions["verifyRunEventAppendToken"],
  trustServerEnvelope: boolean,
  verifiedContext?: Pick<
    ChatRequestContext,
    "runtimeTargetKind" | "runtimeTargetEnvironmentId"
  >,
  bindInferenceTokenHeader = false,
  verifyRunTerminalToken?: ParseHostedChatRequestOptions["verifyRunTerminalToken"],
): Promise<ParsedHostedChatRequest | Response> {
  const token = readRequestHeader(request, RUN_EVENT_APPEND_TOKEN_HEADER);
  if (!token) return withoutVerifiedWriterToken(parsedRequest, trustServerEnvelope);

  const projectId = resolveWriterTokenProjectId(parsedRequest);
  const runId = parsedRequest.durableRootRun?.runId;
  const verification = await verifyPresentedWriterToken(
    token,
    parsedRequest,
    projectId,
    runId,
    verifyRunEventAppendToken,
  );
  if (!projectId || !runId || !verification.verified) {
    return Response.json(
      { errorCode: "INVALID_RUN_EVENT_APPEND_TOKEN" },
      { status: 403 },
    );
  }

  if (
    !trustServerEnvelope &&
    (verification.taskInputSha256 !== undefined || verification.taskInputRootRunId !== undefined)
  ) {
    return Response.json({ errorCode: "INVALID_HOSTED_TASK_INPUT" }, { status: 403 });
  }

  const rootRunId = verification.rootRunId;
  if (!isValidVerifiedRootRunId(rootRunId)) {
    return Response.json({ errorCode: "INVALID_TASK_INPUT" }, { status: 403 });
  }

  const inferenceAuthToken = bindInferenceTokenHeader
    ? readInferenceTokenHeader(request)
    : undefined;
  if (inferenceAuthToken !== undefined && typeof inferenceAuthToken !== "string") {
    return inferenceAuthToken;
  }
  // Bound only behind a verified run-event token: the grant acts as a person,
  // so a request the control plane did not sign for this run never binds one.
  const delegatedUserToken = readDelegatedUserTokenHeader(request);
  if (delegatedUserToken !== undefined && typeof delegatedUserToken !== "string") {
    return delegatedUserToken;
  }

  // The grant rides on the verified token, so it is trusted on every path that
  // presents one — including the durable-chat path, whose body stays untrusted.
  const grantedIntegrationToolNames = sanitizeGrantedIntegrationToolNames(
    verification.integrationTools,
  );

  const resumeToolCall = parsedRequest.serverResolvedResumeToolCall;
  const verifiedResumeToolCall = trustServerEnvelope
    ? resumeToolCall
    : await verifyUntrustedResumeToolCall(resumeToolCall, verification);
  if (verifiedResumeToolCall instanceof Response) return verifiedResumeToolCall;
  const verifiedToolExposureCheckpoint = trustServerEnvelope
    ? undefined
    : await verifyUntrustedToolExposureCheckpoint(parsedRequest, verification);
  if (verifiedToolExposureCheckpoint instanceof Response) return verifiedToolExposureCheckpoint;

  const buildVerifiedRequest = (): ParsedHostedChatRequest => (
    {
      ...(trustServerEnvelope
        ? parsedRequest
        : stripUnverifiedServerResolvedRequestState(parsedRequest)),
      ...(trustServerEnvelope ? { serverEnvelopeVerified: true as const } : {}),
      ...(rootRunId !== undefined ? { serverResolvedRootRunId: rootRunId } : {}),
      ...(parsedRequest.projectId ? {} : { serverResolvedRunProjectId: projectId }),
      ...(verifiedContext
        ? { validatedContext: { ...parsedRequest.validatedContext, ...verifiedContext } }
        : {}),
      ...(grantedIntegrationToolNames.length > 0
        ? { serverResolvedIntegrationToolNames: grantedIntegrationToolNames }
        : {}),
      ...(trustServerEnvelope &&
          Object.hasOwn(parsedRequest, "serverResolvedTrustedHostedHistoryMessageIds")
        ? {
          serverResolvedTrustedHostedHistoryMessageIds:
            parsedRequest.serverResolvedTrustedHostedHistoryMessageIds,
        }
        : {}),
      ...(verifiedResumeToolCall ? { serverResolvedResumeToolCall: verifiedResumeToolCall } : {}),
      ...(verifiedToolExposureCheckpoint
        ? { serverResolvedToolExposureCheckpoint: verifiedToolExposureCheckpoint }
        : {}),
      forwardedProps: trustServerEnvelope
        ? parsedRequest.forwardedProps
        : stripUnverifiedServerResolvedForwardedProps(parsedRequest.forwardedProps),
    }
  );
  const verifiedRequest = buildVerifiedRequest();
  if (verifyRunEventAppendToken) {
    registerHostedPlatformDependencyRequest(
      verifiedRequest,
      verification,
      { projectId, runId, ...(parsedRequest.agentId ? { agentId: parsedRequest.agentId } : {}) },
      verifyRunEventAppendToken,
      parsedRequest.authToken,
    );
  }
  registerHostedRunEventWriterToken(
    verifiedRequest,
    {
      token,
      projectId,
      runId,
    },
  );
  registerHostedInferenceCredential(verifiedRequest, inferenceAuthToken);
  registerHostedDelegatedUserCredential(
    verifiedRequest,
    delegatedUserToken,
    runId,
    // The run invocation token: the renewal route accepts it while the run is live.
    parsedRequest.authToken,
  );
  registerHostedTerminalCredential(
    verifiedRequest,
    readRequestHeader(request, RUN_TERMINAL_TOKEN_HEADER),
    token,
    verifyRunEventAppendToken,
    verifyRunTerminalToken,
    trustServerEnvelope ? undefined : verification,
  );
  registerHostedAgentPauseCredential(
    verifiedRequest,
    readIngressCredential(request, INGRESS_RUN_STOP_TOKEN_HEADER) ?? undefined,
  );
  return verifiedRequest;
}

function stripUnverifiedServerResolvedRequestState(
  parsedRequest: ParsedHostedChatRequest,
): ParsedHostedChatRequest {
  const {
    serverResolvedTaskInput: _serverResolvedTaskInput,
    serverResolvedRootRunId: _serverResolvedRootRunId,
    serverResolvedRunProjectId: _serverResolvedRunProjectId,
    serverResolvedProviderReplayCheckpoints: _serverResolvedProviderReplayCheckpoints,
    serverResolvedTrustedHostedHistoryMessageIds: _serverResolvedTrustedHostedHistoryMessageIds,
    serverResolvedResumeToolCall: _serverResolvedResumeToolCall,
    serverResolvedToolExposureCheckpoint: _serverResolvedToolExposureCheckpoint,
    ...publicParsedRequest
  } = parsedRequest;
  return publicParsedRequest;
}

/**
 * SHA-256 of a tool exposure checkpoint as the run-event token binds it: the
 * JSON text of `{ version, loadedToolNames }` in that key order.
 */
export function computeToolExposureCheckpointSha256(
  checkpoint: ToolExposureCheckpoint,
): Promise<string> {
  return computeHash(privateJsonStringify({
    version: checkpoint.version,
    loadedToolNames: checkpoint.loadedToolNames,
  }));
}

/**
 * Keep only names that are canonical integration tool ids, deduplicated and
 * capped. The grant is signed, so this guards against a control-plane bug
 * rather than an attacker; one malformed name is dropped on its own instead of
 * discarding the whole grant.
 */
function sanitizeGrantedIntegrationToolNames(
  toolNames: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(toolNames)) return [];
  const sanitized: string[] = [];
  const seen = new Set<string>();
  for (const toolName of toolNames) {
    if (
      typeof toolName !== "string" ||
      toolName.length === 0 ||
      toolName.length > MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH ||
      toolName.trim() !== toolName ||
      parseIntegrationToolIdentity(toolName) === null ||
      seen.has(toolName)
    ) {
      continue;
    }
    seen.add(toolName);
    sanitized.push(toolName);
    if (sanitized.length >= MAX_GRANTED_INTEGRATION_TOOL_NAMES) break;
  }
  return sanitized;
}

function stripUnverifiedServerResolvedForwardedProps(
  forwardedProps: ParsedHostedChatRequest["forwardedProps"],
): ParsedHostedChatRequest["forwardedProps"] {
  if (!forwardedProps) return undefined;
  const sanitized = Object.fromEntries(
    Object.entries(forwardedProps).filter(([key]) => !key.startsWith("serverResolved")),
  );

  // The integration grant is nested one level down, so the top-level filter
  // above does not reach it. Leaving a caller-supplied copy in place would let
  // any future reader mistake it for server-resolved state.
  const runtimeOverrides = sanitized.runtimeOverrides;
  if (
    isRecord(runtimeOverrides) &&
    Object.hasOwn(runtimeOverrides, "serverResolvedIntegrationTools")
  ) {
    const sanitizedRuntimeOverrides = Object.fromEntries(
      Object.entries(runtimeOverrides).filter(([key]) => key !== "serverResolvedIntegrationTools"),
    );
    if (Object.keys(sanitizedRuntimeOverrides).length > 0) {
      sanitized.runtimeOverrides = sanitizedRuntimeOverrides;
    } else {
      delete sanitized.runtimeOverrides;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function getValidationErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "validation failed";
}

function normalizeProjectSlug(projectSlug: string | undefined): string | undefined {
  const normalized = projectSlug?.trim();
  return normalized || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapRawToolCallState(state: string): ChatToolPartState {
  switch (state) {
    case "streaming":
      return "input-streaming";
    case "pending":
      return "pending";
    case "error":
      return "completed";
    default:
      return "completed";
  }
}

function appendRawHostedToolCall(
  part: Record<string, unknown>,
  parts: ChatUiMessagePart[],
  partIndexByToolCallId: Map<string, number>,
  knownToolNames: Map<string, string>,
  knownToolInputs: Map<string, Record<string, unknown>>,
): void {
  const rawPart: Record<string, unknown> = part;
  const rawId = rawPart["id"];
  const rawName = rawPart["name"];
  const toolCallId = typeof rawId === "string" ? rawId : "";
  const toolName = typeof rawName === "string" ? rawName : "";
  const state = typeof part.state === "string" ? part.state : "completed";
  if (!toolCallId || !toolName) return;

  const input = isRecord(part.input) ? part.input : {};
  knownToolNames.set(toolCallId, toolName);
  knownToolInputs.set(toolCallId, input);
  partIndexByToolCallId.set(toolCallId, parts.length);
  parts.push({
    type: "tool_call",
    toolCallId,
    toolName,
    input,
    state: mapRawToolCallState(state),
    ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
  });
}

function appendRawHostedToolResult(
  part: Record<string, unknown>,
  parts: ChatUiMessagePart[],
  partIndexByToolCallId: Map<string, number>,
  knownToolNames: Map<string, string>,
  knownToolInputs: Map<string, Record<string, unknown>>,
): void {
  const toolCallId = typeof part.tool_call_id === "string" ? part.tool_call_id : "";
  const explicitToolName = typeof part.tool_name === "string" ? part.tool_name : "";
  const toolName = explicitToolName || knownToolNames.get(toolCallId);
  if (!toolCallId || !toolName) return;

  const resultPart: ChatUiMessagePart = {
    type: "tool_call",
    toolCallId,
    toolName,
    input: knownToolInputs.get(toolCallId) ?? {},
    state: part.is_error === true ? "output-error" : "output-available",
    output: part.output,
    ...(part.is_error === true ? { errorText: stringifyUnknown(part.output ?? "Tool error") } : {}),
    ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
  };

  const existingIndex = partIndexByToolCallId.get(toolCallId);
  if (existingIndex !== undefined) {
    const existingPart = parts[existingIndex];
    if (existingPart && isRecord(existingPart)) {
      parts[existingIndex] = {
        ...existingPart,
        state: resultPart.state,
        output: resultPart.output,
        ...(resultPart.errorText ? { errorText: resultPart.errorText } : {}),
      } as ChatUiMessagePart;
    }
  } else {
    parts.push(resultPart);
  }
}

function normalizeHostedChatMessage(
  message: HostedChatRequest["messages"][number],
  knownToolNames: Map<string, string>,
  knownToolInputs: Map<string, Record<string, unknown>>,
): ChatUiMessage {
  const parts: ChatUiMessagePart[] = [];
  const partIndexByToolCallId = new Map<string, number>();

  for (const part of message.parts) {
    const uiToolIdentity = getHostedChatUiToolIdentity(part);
    if (uiToolIdentity) {
      knownToolNames.set(uiToolIdentity.toolCallId, uiToolIdentity.toolName);
      const input = isRecord(part as unknown)
        ? (part as Record<string, unknown>)["input"]
        : undefined;
      if (isRecord(input)) {
        knownToolInputs.set(uiToolIdentity.toolCallId, input);
      }
      partIndexByToolCallId.set(uiToolIdentity.toolCallId, parts.length);
    }

    if (isRecord(part) && part.type === "tool_call" && "id" in part && "name" in part) {
      appendRawHostedToolCall(part, parts, partIndexByToolCallId, knownToolNames, knownToolInputs);
      continue;
    }

    if (isRecord(part) && part.type === "tool_result") {
      appendRawHostedToolResult(
        part,
        parts,
        partIndexByToolCallId,
        knownToolNames,
        knownToolInputs,
      );
      continue;
    }

    parts.push(part as ChatUiMessagePart);
  }

  return {
    ...message,
    role: message.role as ChatUiMessageRole,
    parts,
  };
}

function normalizeHostedChatRequestMessages(
  messages: HostedChatRequest["messages"],
): ChatUiMessage[] {
  const knownToolNames = new Map<string, string>();
  const knownToolInputs = new Map<string, Record<string, unknown>>();

  return messages.map((message) =>
    normalizeHostedChatMessage(message, knownToolNames, knownToolInputs)
  );
}

function isBlankProjectSlug(projectSlug: string | undefined): boolean {
  return projectSlug !== undefined && !normalizeProjectSlug(projectSlug);
}

function projectAccessFailureStatus(
  access: { error: { statusCode: number; errorCode: string } },
): number {
  if (access.error.statusCode === 503 && access.error.errorCode === "SERVER_ERROR") return 503;
  return access.error.statusCode === 404 ? 404 : 403;
}

async function verifyHostedChatProjectAccess(input: {
  projectId: string | null;
  authToken: string;
  requestedProjectSlug?: string;
  verifyProjectAccess?: ParseHostedChatRequestOptions["verifyProjectAccess"];
}): Promise<{ projectSlug?: string } | Response> {
  if (!input.projectId || !input.verifyProjectAccess) {
    return { projectSlug: normalizeProjectSlug(input.requestedProjectSlug) };
  }

  const access = await input.verifyProjectAccess({
    projectId: input.projectId,
    authToken: input.authToken,
  });
  if (access.success) {
    const requestedProjectSlug = normalizeProjectSlug(input.requestedProjectSlug);
    const verifiedProjectSlug = normalizeProjectSlug(access.projectSlug);
    if (
      requestedProjectSlug &&
      verifiedProjectSlug &&
      requestedProjectSlug !== verifiedProjectSlug
    ) {
      return Response.json(
        {
          errorCode: "FORBIDDEN",
          message: "Project slug does not match verified project access",
        },
        { status: 403 },
      );
    }
    return { projectSlug: verifiedProjectSlug };
  }

  return Response.json(
    { errorCode: access.error.errorCode, message: access.error.message },
    {
      status: projectAccessFailureStatus(access),
    },
  );
}

/** Request payload for build parsed hosted chat. */
type BuildParsedHostedChatRequestInput = {
  chatRequest: HostedChatRequest;
  agentId?: string;
  agentConfig?: RuntimeAgentMarkdownDefinition;
  authToken: string;
  userId: string;
  verifyProjectAccess?: ParseHostedChatRequestOptions["verifyProjectAccess"];
};

async function buildParsedHostedChatRequestInternal(
  input: BuildParsedHostedChatRequestInput,
): Promise<ParsedHostedChatRequest | Response> {
  const {
    messages,
    context: chatContext,
    model,
    allowDelegation,
    forwardedProps,
    serverResolvedProviderReplayCheckpoints,
    serverResolvedTrustedHostedHistoryMessageIds,
    resumeToolCall,
    runtimeOverrides,
    durableRootRun,
  } = input.chatRequest;
  const projectId = chatContext.projectId;
  const projectSlug = chatContext.projectSlug;
  const conversationId = chatContext.conversationId;

  if (isBlankProjectSlug(projectSlug)) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid request",
      validationMessage: "context.projectSlug cannot be blank",
    });
  }

  if (input.verifyProjectAccess && !projectId && normalizeProjectSlug(projectSlug)) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid request",
      validationMessage: "context.projectSlug requires verified context.projectId",
    });
  }

  if (input.agentConfig && input.agentId && input.agentConfig.id !== input.agentId) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid runtime agent invocation",
      validationMessage: "agentConfig.id must match the requested agent id",
    });
  }

  const access = await verifyHostedChatProjectAccess({
    projectId,
    authToken: input.authToken,
    requestedProjectSlug: projectSlug,
    verifyProjectAccess: input.verifyProjectAccess,
  });
  if (access instanceof Response) {
    return access;
  }
  const verifiedProjectSlug = access.projectSlug;
  const {
    runtimeTargetKind: _runtimeTargetKind,
    runtimeTargetEnvironmentId: _runtimeTargetEnvironmentId,
    ...publicChatContext
  } = chatContext;
  const validatedContext: ChatRequestContext = {
    ...publicChatContext,
    projectSlug: verifiedProjectSlug,
  };

  return {
    agentId: input.agentId,
    userId: input.userId,
    authToken: input.authToken,
    messages: normalizeHostedChatRequestMessages(messages),
    validatedContext,
    projectId,
    projectSlug: verifiedProjectSlug,
    conversationId,
    parentRunId: durableRootRun?.runId,
    upstreamParentConversationId: durableRootRun?.parentConversationId,
    upstreamParentRunId: durableRootRun?.parentRunId,
    spawnedFromToolCallId: durableRootRun?.spawnedFromToolCallId,
    model,
    allowDelegation,
    forwardedProps,
    ...(Object.hasOwn(input.chatRequest, "serverResolvedProviderReplayCheckpoints")
      ? { serverResolvedProviderReplayCheckpoints }
      : {}),
    ...(Object.hasOwn(input.chatRequest, "serverResolvedTrustedHostedHistoryMessageIds")
      ? { serverResolvedTrustedHostedHistoryMessageIds }
      : {}),
    ...(resumeToolCall ? { serverResolvedResumeToolCall: resumeToolCall } : {}),
    runtimeOverrides,
    durableRootRun,
    persistLatestUserMessageBeforeDurableRun: false,
    ...(input.agentConfig ? { agentConfig: input.agentConfig } : {}),
  };
}

/** Builds a public hosted chat request without trusting client-supplied runtime targets. */
export function buildParsedHostedChatRequest(
  input: BuildParsedHostedChatRequestInput,
): Promise<ParsedHostedChatRequest | Response> {
  return buildParsedHostedChatRequestInternal(input);
}

/** Request payload for parse hosted chat request from. */
export async function parseHostedChatRequestFromRequest(
  request: Request,
  options: ParseHostedChatRequestOptions,
): Promise<ParsedHostedChatRequest | Response> {
  const authenticatedRequest = await options.authenticate(request);
  if (isResponseLike(authenticatedRequest)) {
    return authenticatedRequest;
  }

  const requestBody = await parseRequestJson(request, DEFAULT_MAX_BODY_SIZE_BYTES);
  if (requestBody instanceof Response) return requestBody;

  const parsed = getHostedChatRequestSchema().safeParse(requestBody.value);
  if (!parsed.success) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid request",
      validationMessage: getValidationErrorMessage(parsed.error),
    });
  }

  const parsedRequest = await buildParsedHostedChatRequest({
    authToken: authenticatedRequest.authToken,
    userId: authenticatedRequest.userId,
    chatRequest: parsed.data,
    verifyProjectAccess: options.verifyProjectAccess,
  });
  if (parsedRequest instanceof Response) {
    return parsedRequest;
  }

  return await withVerifiedRunEventAppendToken(
    request,
    parsedRequest,
    options.verifyRunEventAppendToken,
    false,
    undefined,
    true,
    options.verifyRunTerminalToken,
  );
}

function readInvocationTaskInputProof(
  invocation: RuntimeAgentRunInvocation,
  writerVerification: ReturnType<typeof toRunEventAppendTokenResult> | undefined,
) {
  const signedTaskInputSha256 = writerVerification &&
    readOwnDataProperty(writerVerification, "taskInputSha256", "Writer verification", false);
  const signedTaskInputRootRunId = writerVerification &&
    readOwnDataProperty(writerVerification, "taskInputRootRunId", "Writer verification", false);
  if (
    invocation.taskInput === undefined && signedTaskInputSha256 === undefined &&
    signedTaskInputRootRunId === undefined
  ) return undefined;
  if (
    !writerVerification?.verified || typeof signedTaskInputSha256 !== "string" ||
    typeof signedTaskInputRootRunId !== "string"
  ) throw new Error("Missing typed input proof");
  const taskInput = resolveHostedTaskInput(invocation.taskInput, {
    projectId: invocation.run.project.projectId,
    rootRunId: signedTaskInputRootRunId,
    runId: invocation.run.runId,
  });
  if (!taskInput) throw new Error("Invalid typed input proof");
  return { taskInput, sha256: signedTaskInputSha256 };
}

function finishVerifiedRuntimeInvocation(
  verifiedRequest: ParsedHostedChatRequest,
  invocation: RuntimeAgentRunInvocation,
  verifiedTaskInput: HostedTaskInput | undefined,
): ParsedHostedChatRequest | Response {
  if (verifiedTaskInput) {
    verifiedRequest.serverResolvedTaskInput = authorizeHostedTaskInput(verifiedTaskInput);
  }
  if (
    verifiedTaskInput && verifiedRequest.serverResolvedRootRunId !== undefined &&
    verifiedTaskInput.rootRunId !== verifiedRequest.serverResolvedRootRunId
  ) return Response.json({ errorCode: "INVALID_TASK_INPUT" }, { status: 403 });

  // Request-scoped agent definitions may only come from the trusted control plane.
  if (verifiedRequest.agentConfig && verifiedRequest.serverEnvelopeVerified !== true) {
    return Response.json(
      { errorCode: "CONTROL_PLANE_AUTH_REQUIRED" },
      { status: 403 },
    );
  }
  if (verifiedRequest.serverEnvelopeVerified === true && invocation.taskId) {
    verifiedRequest.taskId = invocation.taskId;
  }
  if (verifiedRequest.serverEnvelopeVerified === true && invocation.resumeToolCall) {
    verifiedRequest.serverResolvedResumeToolCall = invocation.resumeToolCall;
  }
  // The parsed invocation holds the header credential when one was sent.
  registerHostedInferenceCredential(
    verifiedRequest,
    verifiedRequest.serverEnvelopeVerified === true
      ? invocation.credentials?.inferenceAuthToken
      : undefined,
  );
  return verifiedRequest;
}

function invocationWriterVerifier(
  invocation: RuntimeAgentRunInvocation,
  options: ParseRuntimeAgentRunInvocationHostedChatRequestOptions,
  writerToken: string | undefined,
  writerVerification: ReturnType<typeof toRunEventAppendTokenResult> | undefined,
): ParseHostedChatRequestOptions["verifyRunEventAppendToken"] {
  return writerVerification
    ? (
      input: Parameters<NonNullable<ParseHostedChatRequestOptions["verifyRunEventAppendToken"]>>[0],
    ) =>
      input.token === writerToken && input.projectId === invocation.run.project.projectId &&
        input.runId === invocation.run.runId
        ? Promise.resolve(writerVerification)
        : options.verifyRunEventAppendToken?.(input) ?? Promise.resolve({ verified: false })
    : options.verifyRunEventAppendToken;
}

function hasInvalidInvocationWriterToken(
  writerToken: string | undefined,
  verification: ReturnType<typeof toRunEventAppendTokenResult> | undefined,
): boolean {
  return !!writerToken && !verification?.verified;
}

/** Request payload for parse runtime agent run invocation hosted chat request from. */
export async function parseRuntimeAgentRunInvocationHostedChatRequestFromRequest(
  request: Request,
  options: ParseRuntimeAgentRunInvocationHostedChatRequestOptions,
): Promise<ParsedHostedChatRequest | Response> {
  const authenticatedRequest = await options.authenticate(request);
  if (isResponseLike(authenticatedRequest)) {
    return authenticatedRequest;
  }

  // The inference and source credentials may arrive as ingress headers, which
  // the runtime took off the request before any await. A header takes the
  // place of the body field; a body field that differs from it is rejected.
  const ingressCredentials = readInvocationIngressCredentials(request);
  // Validate native body processing before and after reading the body.
  assertNativeBodyProcessing();
  const requestBody = await parseRequestJson(request, DEFAULT_MAX_BODY_SIZE_BYTES);
  assertNativeBodyProcessing();
  if (requestBody instanceof Response) return requestBody;

  const invocation = safeParseRuntimeAgentRunInvocationValue(
    requestBody.value,
    ingressCredentials,
  );
  if (!invocation.success) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid runtime agent invocation",
      validationMessage: getValidationErrorMessage(invocation.error),
    });
  }

  if (invocation.data.run.requestedByUserId === null) {
    return Response.json({ errorCode: "INVALID_RUNTIME_AGENT_INVOCATION" }, { status: 403 });
  }

  // Verify any typed binding before project/source discovery. Body fields never
  // supply authority: the root and digest must come from the signed verifier.
  const writerToken = readRequestHeader(request, RUN_EVENT_APPEND_TOKEN_HEADER);
  const writerVerification = writerToken && options.verifyRunEventAppendToken
    ? toRunEventAppendTokenResult(
      await options.verifyRunEventAppendToken({
        token: writerToken,
        projectId: invocation.data.run.project.projectId,
        runId: invocation.data.run.runId,
        agentId: invocation.data.run.agentId,
      }),
    )
    : undefined;
  let verifiedTaskInput: HostedTaskInput | undefined;
  try {
    const proof = readInvocationTaskInputProof(invocation.data, writerVerification);
    if (proof !== undefined) {
      verifiedTaskInput = proof.taskInput;
      if (await computeHash(encodeHostedTaskInput(verifiedTaskInput)) !== proof.sha256) {
        throw new Error("Invalid typed input proof");
      }
    }
  } catch {
    return Response.json({ errorCode: "INVALID_TASK_INPUT" }, { status: 403 });
  }
  if (hasInvalidInvocationWriterToken(writerToken, writerVerification)) {
    return Response.json({ errorCode: "INVALID_RUN_EVENT_APPEND_TOKEN" }, { status: 403 });
  }

  const chatRequest = getHostedChatRequestSchema().safeParse(
    buildHostedChatRequestInputFromRuntimeAgentInvocation(invocation.data),
  );
  if (!chatRequest.success) {
    return createValidationErrorResponse({
      messagePrefix: "Invalid runtime agent invocation",
      validationMessage: getValidationErrorMessage(chatRequest.error),
    });
  }

  const parsedRequest = await buildParsedHostedChatRequestInternal({
    authToken: authenticatedRequest.authToken,
    userId: invocation.data.run.requestedByUserId,
    chatRequest: chatRequest.data,
    agentId: invocation.data.run.agentId,
    agentConfig: invocation.data.agentConfig,
    verifyProjectAccess: options.verifyProjectAccess,
  });
  if (parsedRequest instanceof Response) {
    return parsedRequest;
  }

  const sourceBindingError = options.verifyRuntimeSourceBinding
    ? await options.verifyRuntimeSourceBinding(invocation.data.agentSource)
    : verifyHostedRuntimeSourceBinding(options.runtimeSource, invocation.data.agentSource);
  if (sourceBindingError) {
    return Response.json(
      { errorCode: sourceBindingError.errorCode },
      { status: sourceBindingError.status },
    );
  }

  const verifiedRequest = await withVerifiedRunEventAppendToken(
    request,
    parsedRequest,
    invocationWriterVerifier(invocation.data, options, writerToken, writerVerification),
    true,
    {
      runtimeTargetKind: chatRequest.data.context.runtimeTargetKind,
      runtimeTargetEnvironmentId: chatRequest.data.context.runtimeTargetEnvironmentId,
    },
    false,
    options.verifyRunTerminalToken,
  );
  if (verifiedRequest instanceof Response) {
    return verifiedRequest;
  }

  return finishVerifiedRuntimeInvocation(verifiedRequest, invocation.data, verifiedTaskInput);
}
