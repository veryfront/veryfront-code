import {
  INGRESS_DELEGATED_USER_TOKEN_HEADER,
  INGRESS_INFERENCE_TOKEN_HEADER,
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import {
  hostedAcceptedChildEvidence,
  hostedInheritedRunAdmitter,
  hostedTerminalCanonicalRunId,
} from "../hosted/terminal-credential.ts";
import { containsBrokerCredential } from "#veryfront/agent/service/broker-credentials.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import {
  createApplicationRequest,
  isInfrastructureOnlyRequestHeader,
} from "#veryfront/security/http/application-request.ts";
import {
  buildParsedHostedAgUiRequest,
  createHostedAgUiValidationErrorResponse,
  type ParsedHostedAgUiRequest,
} from "../hosted/ag-ui-chat-request.ts";
import {
  createHostedRunEventWriterCapabilityForRequest,
  type HostedRunEventWriterCapability,
} from "../hosted/child-run-event-writer-token.ts";
import {
  type ParsedHostedChatRequest,
  parseHostedChatRequestFromRequest,
  type ParseHostedChatRequestOptions,
} from "../hosted/chat-request-parser.ts";
import { createHostedInferenceModelResolver } from "../hosted/inference-credential.ts";
import type { AgentModelRuntimeResolver } from "../runtime/model-transport.ts";
import { parseAgUiRuntimeRequestOrError } from "../runtime/ag-ui-contract.ts";
import type { ExecutorRuntimePrepareRequest } from "../hosted/executor-runtime-prepare-schema.ts";
import { isResponseLike } from "./response-like.ts";

export type ManagedAgentIngressKind = "durable" | "ag-ui";

export interface ManagedRunEventWriterCapabilityOptions {
  apiUrl: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** Private parsed request and credentials available only to trusted broker preparation. */
export interface ManagedAgentBrokerIngressAuthority<
  TRequest extends ParsedHostedChatRequest = ParsedHostedChatRequest,
> {
  getParsedRequest(): TRequest;
  createInferenceModelResolver(options?: { apiBaseUrl?: string }):
    | AgentModelRuntimeResolver
    | undefined;
  createRunEventWriterCapability(
    options: ManagedRunEventWriterCapabilityOptions,
  ): HostedRunEventWriterCapability | undefined;
}

export type ManagedAgentExecutorAgUiState = Readonly<{
  threadId: string;
  runId: string;
  parentRunId: string | null;
  tools: JsonValue;
  context: JsonValue;
  state?: JsonValue;
}>;

/** Detached bounded application data, without HTTP objects or broker credentials. */
export type ManagedAgentExecutorRequest = Readonly<{
  protocolVersion: 1;
  kind: ManagedAgentIngressKind;
  agentId: string | null;
  userId: string;
  messages: JsonValue;
  context: JsonValue;
  projectId: string | null;
  projectSlug: string | null;
  conversationId: string | null;
  parentRunId: string | null;
  upstreamParentConversationId: string | null;
  upstreamParentRunId: string | null;
  spawnedFromToolCallId: string | null;
  model: string | null;
  allowDelegation: boolean | null;
  forwardedProps: JsonValue;
  runtimeOverrides: JsonValue;
  durableRootRun: JsonValue;
  persistLatestUserMessageBeforeDurableRun: boolean;
  serverEnvelopeVerified: boolean;
  serverResolvedIntegrationToolNames: JsonValue;
  serverResolvedProviderReplayCheckpoints?: JsonValue;
  serverResolvedTrustedHostedHistoryMessageIds?: string[];
  serverResolvedResumeToolCall?: ExecutorRuntimePrepareRequest["serverResolvedResumeToolCall"];
  agUi?: ManagedAgentExecutorAgUiState;
}>;

export type ManagedDurableAgentIngressResult = Readonly<{
  kind: "durable";
  broker: ManagedAgentBrokerIngressAuthority<ParsedHostedChatRequest>;
  executor: ManagedAgentExecutorRequest & { kind: "durable" };
}>;

export type ManagedAgUiAgentIngressResult = Readonly<{
  kind: "ag-ui";
  broker: ManagedAgentBrokerIngressAuthority<ParsedHostedAgUiRequest>;
  executor: ManagedAgentExecutorRequest & {
    kind: "ag-ui";
    agUi: ManagedAgentExecutorAgUiState;
  };
}>;

/** Preserve the distinct durable and direct AG-UI ingress contracts. */
export type ManagedAgentIngressResult =
  | ManagedDurableAgentIngressResult
  | ManagedAgUiAgentIngressResult;

export type ParseManagedAgUiAgentIngressOptions =
  & Pick<
    ParseHostedChatRequestOptions,
    "authenticate" | "verifyProjectAccess"
  >
  & { forwardedConfigNamespace?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeForwardedProps(value: unknown): unknown {
  if (!isRecord(value)) return null;
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.startsWith("serverResolved")) sanitized[key] = entry;
  }
  const runtimeOverrides = sanitized.runtimeOverrides;
  if (
    isRecord(runtimeOverrides) && Object.hasOwn(runtimeOverrides, "serverResolvedIntegrationTools")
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
  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

/** Bun retains source headers when Request init supplies a replacement list. */
function removeRetainedInfrastructureHeaders(request: Request): Request {
  const headers = request.headers;
  for (const name of [...headers.keys()]) {
    if (isInfrastructureOnlyRequestHeader(name)) headers.delete(name);
  }
  return request;
}

function boundedExecutorRequest(value: unknown): ManagedAgentExecutorRequest {
  const snapshot = snapshotBoundedJsonValue(value);
  if (!snapshot.success) {
    throw new TypeError("Managed agent executor request must contain bounded JSON data");
  }
  return snapshot.value as ManagedAgentExecutorRequest;
}

function createBrokerAuthority<TRequest extends ParsedHostedChatRequest>(
  parsedRequest: TRequest,
): ManagedAgentBrokerIngressAuthority<TRequest> {
  const authority = Object.create(null) as ManagedAgentBrokerIngressAuthority<TRequest>;
  Object.defineProperties(authority, {
    getParsedRequest: {
      enumerable: false,
      value: () => parsedRequest,
    },
    createInferenceModelResolver: {
      enumerable: false,
      value: (options?: { apiBaseUrl?: string }) =>
        createHostedInferenceModelResolver(parsedRequest, options),
    },
    createRunEventWriterCapability: {
      enumerable: false,
      value: (options: ManagedRunEventWriterCapabilityOptions) => {
        const runId = parsedRequest.durableRootRun?.runId;
        return runId
          ? createHostedRunEventWriterCapabilityForRequest(parsedRequest, {
            ...options,
            runId,
            canonicalRunId: hostedTerminalCanonicalRunId(parsedRequest),
            inheritedAdmitter: hostedInheritedRunAdmitter(parsedRequest, options),
            acceptedChildEvidence: (projectId, signal) =>
              hostedAcceptedChildEvidence(parsedRequest, projectId, signal, options),
          })
          : undefined;
      },
    },
  });
  return Object.freeze(authority);
}

function requestCredentials(request: Request): (string | null)[] {
  return [
    readIngressCredential(request, "authorization"),
    readIngressCredential(request, INGRESS_RUN_EVENT_TOKEN_HEADER),
    readIngressCredential(request, INGRESS_INFERENCE_TOKEN_HEADER),
    readIngressCredential(request, INGRESS_DELEGATED_USER_TOKEN_HEADER),
  ];
}

function createExecutorRequest(
  kind: ManagedAgentIngressKind,
  parsedRequest: ParsedHostedChatRequest,
  credentials: readonly (string | null)[],
  agUiInput?: ParsedHostedAgUiRequest["agUiInput"],
): ManagedAgentExecutorRequest | Response {
  const { projectSlug, ...context } = parsedRequest.validatedContext;
  const request = {
    protocolVersion: 1,
    kind,
    agentId: parsedRequest.agentId ?? null,
    userId: parsedRequest.userId,
    messages: parsedRequest.messages,
    context: projectSlug === undefined ? context : { ...context, projectSlug },
    projectId: parsedRequest.projectId,
    projectSlug: parsedRequest.projectSlug ?? null,
    conversationId: parsedRequest.conversationId ?? null,
    parentRunId: parsedRequest.parentRunId ?? null,
    upstreamParentConversationId: parsedRequest.upstreamParentConversationId ?? null,
    upstreamParentRunId: parsedRequest.upstreamParentRunId ?? null,
    spawnedFromToolCallId: parsedRequest.spawnedFromToolCallId ?? null,
    model: parsedRequest.model ?? null,
    allowDelegation: parsedRequest.allowDelegation ?? null,
    forwardedProps: sanitizeForwardedProps(parsedRequest.forwardedProps),
    runtimeOverrides: parsedRequest.runtimeOverrides ?? null,
    durableRootRun: parsedRequest.durableRootRun ?? null,
    persistLatestUserMessageBeforeDurableRun:
      parsedRequest.persistLatestUserMessageBeforeDurableRun,
    serverEnvelopeVerified: parsedRequest.serverEnvelopeVerified === true,
    serverResolvedIntegrationToolNames: parsedRequest.serverResolvedIntegrationToolNames ?? [],
    ...(parsedRequest.serverEnvelopeVerified === true &&
        Object.hasOwn(parsedRequest, "serverResolvedProviderReplayCheckpoints")
      ? {
        serverResolvedProviderReplayCheckpoints:
          parsedRequest.serverResolvedProviderReplayCheckpoints,
      }
      : {}),
    ...(parsedRequest.serverEnvelopeVerified === true &&
        Object.hasOwn(parsedRequest, "serverResolvedTrustedHostedHistoryMessageIds")
      ? {
        serverResolvedTrustedHostedHistoryMessageIds:
          parsedRequest.serverResolvedTrustedHostedHistoryMessageIds,
      }
      : {}),
    ...(Object.hasOwn(parsedRequest, "serverResolvedResumeToolCall") &&
        parsedRequest.serverResolvedResumeToolCall !== undefined
      ? { serverResolvedResumeToolCall: parsedRequest.serverResolvedResumeToolCall }
      : {}),
    ...(agUiInput
      ? {
        agUi: {
          threadId: agUiInput.threadId,
          runId: agUiInput.runId,
          parentRunId: agUiInput.parentRunId ?? null,
          tools: agUiInput.tools,
          context: agUiInput.context,
          ...(Object.hasOwn(agUiInput, "state") && agUiInput.state !== undefined
            ? { state: agUiInput.state }
            : {}),
        },
      }
      : {}),
  };
  const executor = boundedExecutorRequest(request);
  if (containsBrokerCredential(executor, [parsedRequest.authToken, ...credentials])) {
    return Response.json({ errorCode: "BROKER_INGRESS_SCOPE_DENIED" }, { status: 403 });
  }
  return executor;
}

/** Parse the trusted broker's direct canonical durable-run ingress. */
export async function parseManagedDurableAgentIngress(
  request: Request,
  options: ParseHostedChatRequestOptions,
): Promise<ManagedDurableAgentIngressResult | Response> {
  const credentials = requestCredentials(request);
  const parsedRequest = await parseHostedChatRequestFromRequest(request, options);
  if (isResponseLike(parsedRequest)) return parsedRequest;
  const executor = createExecutorRequest("durable", parsedRequest, credentials);
  if (isResponseLike(executor)) return executor;
  return Object.freeze({
    kind: "durable" as const,
    broker: createBrokerAuthority(parsedRequest),
    executor: executor as
      & ManagedAgentExecutorRequest
      & { kind: "durable" },
  });
}

/** Parse direct request-owned AG-UI ingress; project requests require access verification. */
export async function parseManagedAgUiAgentIngress(
  request: Request,
  options: ParseManagedAgUiAgentIngressOptions,
): Promise<ManagedAgUiAgentIngressResult | Response> {
  const credentials = requestCredentials(request);
  const applicationRequest = removeRetainedInfrastructureHeaders(
    createApplicationRequest(request),
  );
  const principal = await options.authenticate(applicationRequest);
  if (isResponseLike(principal)) return principal;

  const agUiInput = await parseAgUiRuntimeRequestOrError(applicationRequest);
  if (isResponseLike(agUiInput)) {
    return await createHostedAgUiValidationErrorResponse(agUiInput);
  }

  const parsedRequest = await buildParsedHostedAgUiRequest({
    agUiInput,
    authToken: principal.authToken,
    userId: principal.userId,
    forwardedConfigNamespace: options.forwardedConfigNamespace,
    verifyProjectAccess: options.verifyProjectAccess ?? (() =>
      Promise.resolve({
        success: false,
        error: {
          errorCode: "BROKER_INGRESS_SCOPE_DENIED",
          message: "Project access verification is required",
          statusCode: 403,
        },
      })),
  });
  if (isResponseLike(parsedRequest)) return parsedRequest;
  const executor = createExecutorRequest("ag-ui", parsedRequest, credentials, agUiInput);
  if (isResponseLike(executor)) return executor;

  return Object.freeze({
    kind: "ag-ui" as const,
    broker: createBrokerAuthority(parsedRequest),
    executor: executor as
      & ManagedAgentExecutorRequest
      & { kind: "ag-ui"; agUi: ManagedAgentExecutorAgUiState },
  });
}
