import { claimCacheSpaces } from "#veryfront/security/cache-storage.ts";
import { withoutServerOnlyVariables } from "#veryfront/security/sandbox/worker-project-env.ts";
import { readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { runWithVerifiedHostedKnowledge } from "#veryfront/knowledge/verified-hosted-knowledge-context.ts";
import { runWithVerifiedIntegrationHelper } from "#veryfront/integrations/verified-integration-helper-context.ts";
import { RecoveryOwnerAcquisitionConflictError } from "#veryfront/internal-agents/recovery-session-owner.ts";
import { getVerifiedRecoveryExecutionAdmission as getVerifiedControlPlaneRecoveryAdmission } from "#veryfront/internal-agents/recovery-execution-admission.ts";
import { prepareBootNativeRecoveryAdmission } from "#veryfront/internal-agents/managed-recovery-runtime-bootstrap.ts";
import { createNativeExecutionSourceReader } from "#veryfront/internal-agents/native-execution-source-http.ts";
import { createNativeSnapshotFileSystem } from "#veryfront/internal-agents/native-snapshot-filesystem.ts";
import { evaluateHostedConfigSource } from "#veryfront/config/loader.ts";
import { VERYFRONT_CONFIG_FILES } from "#veryfront/config/config-files.ts";
import {
  parseDetachedExecution,
  readAcceptedDetachedExecution,
  startDetachedProjectAgent,
} from "#veryfront/internal-agents/detached-execution.ts";
import type { ProjectEventPersistence } from "#veryfront/agent/hosted/event-persistence-contract.ts";
import { assertWorkerAgentSupported } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { isAgentIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  type CachedSourceObservation,
  observeCachedSource,
} from "#veryfront/platform/adapters/fs/cached-source-observation.ts";
import { bindSourceObservationStages } from "#veryfront/internal-agents/source-observation.ts";
import {
  bindProjectEventWriter,
  createProjectEventWriter,
  getProjectEventPersistenceSchema,
} from "#veryfront/internal-agents/project-event-writer.ts";
import { bindManagedRecoveryCredentials } from "#veryfront/internal-agents/managed-recovery-http.ts";
import {
  assertManagedRecoveryExecutionBinding,
  assertManagedRecoveryRequestBinding,
  bindManagedRecoveryInput,
  bindManagedRecoveryRunSession,
  type ManagedRecoveryRunSession,
} from "#veryfront/internal-agents/managed-recovery-input.ts";
import {
  copyNativeResponse,
  readResponseValue,
  ResponseBodyGet,
  ResponseHeadersGet,
  ResponseStatusGet,
} from "./native-response.ts";
import {
  getServiceRuntimeIdentity,
  RUNTIME_ID_HEADER,
  RUNTIME_MODE_HEADER,
  RUNTIME_NAME_HEADER,
} from "#veryfront/agent/service/runtime-identity.ts";
import {
  inheritTerminalRunControl,
  isTerminalRunToolName,
} from "#veryfront/agent/runtime/terminal-run-control.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import {
  createLivePlatformMcpSource,
  createPlatformMcpCatalogSource,
  platformMcpLegacyName,
  withPlatformMcpPolicyAliases,
  withPlatformMcpToolNameAliases,
} from "#veryfront/agent/platform-mcp-tool-source.ts";
import { createHostOwnedAgentManualPause } from "#veryfront/agent/hosted/manual-pause-credential.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  runWithCacheKeyContext,
  runWithRegistryScopeNamespace,
  tryGetRegistryScopeId,
} from "#veryfront/cache/cache-key-builder.ts";
import { clearRegistryScope } from "#veryfront/registry/project-scoped-registry-manager.ts";
import { clearTranspileCacheForNamespace } from "#veryfront/discovery/transpiler.ts";
import { withResponseCleanup } from "./response-cleanup.ts";
import { markProjectToolSelection } from "#veryfront/agent/runtime/runtime-tool-config.ts";
import { createRemoteToolSourceOwner } from "#veryfront/tool/remote-tool-source-owner.ts";
import { clearProjectDiscoveryCacheForScope } from "./api/project-discovery.ts";
import { resolveVisibleRegistryTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import type { Agent } from "#veryfront/agent";
import type { AgentMcpServerConfig } from "#veryfront/agent/types.ts";
import type { RemoteToolSource, ToolDefinition } from "#veryfront/tool";
import { createPlatformRemoteMCPToolSource } from "#veryfront/tool/remote-mcp.ts";
import {
  renamedPlatformToolNameCounterpart,
  resolveRenamedPlatformToolName,
  withRenamedPlatformToolNames,
} from "#veryfront/tool/platform-tool-renames.ts";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import { defaultChannelInvokeDeps } from "#veryfront/channels/invoke.ts";
import { type RuntimeAgentDiscoveryDeps } from "#veryfront/channels/control-plane.ts";
import { buildServingSpanAttributes } from "#veryfront/routing/registry/registry.ts";
import { getDiscoveredHostTools } from "#veryfront/agent/hosted/veryfront-cloud-agent-service.ts";
import {
  runWithVerifiedCacheApiCredential,
  withoutVerifiedCacheApiCredential,
} from "#veryfront/cache/verified-api-credential-context.ts";
import {
  createRuntimeAgentStreamResponse,
  registerRuntimeChildRunAuthority,
  registerRuntimeInferenceCredential,
  registerRuntimeManualPause,
  type RuntimeAgentStreamExecutionDeps,
} from "#veryfront/internal-agents/run-stream.ts";
import {
  createRuntimeAgentFromMarkdownDefinition,
  inheritRuntimeAgentMarkdownDefinition,
} from "#veryfront/agent/runtime/agent-markdown-adapter.ts";
import {
  bindRemoteToolSourceToProject,
  getRequestedUnresolvedBooleanToolNames,
  type RuntimeRemoteToolConfig,
  VERYFRONT_API_MCP_SOURCE_ID,
  VERYFRONT_CANONICAL_STUDIO_TOOL_PREFIX,
  VERYFRONT_STUDIO_MCP_SOURCE_ID,
  VERYFRONT_STUDIO_TOOL_PREFIX,
} from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import {
  type AgentServiceVeryfrontStudioMcpServerConfig,
  createAgentServiceRemoteMcpConfig,
} from "#veryfront/agent/service/mcp-server-config.ts";
import {
  createMcpToolPolicyGate,
  wrapRemoteToolSourceWithMcpPolicy,
} from "#veryfront/agent/mcp-tool-policy.ts";
import {
  clientAllowsStudioMcp,
  resolveRuntimeClientProfile,
} from "#veryfront/agent/runtime/client-profile.ts";
import {
  resolveRuntimeOwnerInvokeUrl,
  RUNTIME_OWNER_INVOKE_URL_HEADER,
} from "#veryfront/internal-agents/runtime-owner.ts";
import {
  consumeControlPlaneExecuteIngress,
  ControlPlaneRequestError,
  getControlPlaneExecuteIngressKind,
  getVerifiedNativeExecutionSource,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  INTERNAL_AGENT_STREAM_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "#veryfront/internal-agents/request-body.ts";
import {
  AgentRunAlreadyExistsError,
  AgentRunSessionManager,
  agentRunSessionManager,
} from "#veryfront/internal-agents/session-manager.ts";
import {
  buildRuntimeAgentControlPlaneStreamRequestFromInvocation,
  parseInvocationOwnData,
  parseRuntimeAgentRunInvocationValue,
  RuntimeAgentIngressCredentialConflictError,
  type RuntimeAgentIngressCredentials,
} from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import {
  getInternalAgentStreamRequestSchema,
  type InternalAgentStreamRequest,
  type RuntimeAgentSourceContext,
  type RuntimeRunAgentInput,
  toRuntimeRunAgentInput,
} from "#veryfront/internal-agents/schema.ts";
import {
  AUTHENTICATION_REQUIRED,
  CONFIG_INVALID,
  errorToResponse,
  INITIALIZATION_ERROR,
  INVALID_ARGUMENT,
  isVeryfrontError,
  PERMISSION_DENIED,
  SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE,
} from "#veryfront/errors";
import {
  createSourceSnapshotChangedError,
  isSourceSnapshotChangedError,
} from "#veryfront/errors/source-snapshot-change.ts";
import { BaseHandler } from "../response/base.ts";
import type { ResponseBuilder } from "#veryfront/security";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import {
  HTTP_INTERNAL_SERVER_ERROR,
  PRIORITY_MEDIUM_API,
} from "#veryfront/utils/constants/index.ts";
import { reportHandlerFailure } from "./report-handler-failure.ts";
import { buildRuntimeShuttingDownResponse } from "./runtime-shutdown-response.ts";
import { createRunPlatformToolSource } from "./run-terminal-tool-source.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import { isServerShuttingDown } from "../../shutdown-state.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { terminalRoute } from "#veryfront/agent/conversation/terminal-route.ts";
import {
  resolveVeryfrontApiBaseUrlFromHostEnv,
  resolveVeryfrontInferenceApiBaseUrlFromHostEnv,
} from "#veryfront/platform/cloud/resolver.ts";
import { serverLogger } from "#veryfront/utils";
import {
  setActiveSpanAttributes,
  setActiveSpanErrorStatus,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  EnvironmentVariableCache,
  fetchProjectEnvVars,
  filterRuntimeProjectEnv,
  ProjectEnvironmentIdentityResolver,
  runWithProjectEnv,
  unwrapReplayedProjectEnvironmentFailure,
} from "../../project-env/index.ts";
import {
  runWithTrustedProjectEnv,
  type TrustedProjectEnvIdentity,
} from "../../project-env/storage.ts";
import { getHostedConfig, type VeryfrontConfig } from "#veryfront/config/loader.ts";
import {
  capturePlatformDependencySource,
  getVerifiedPlatformToolDependencies,
  isOperatorLeaseOnlyWriter,
  registerPlatformDependencyOwner,
  verifyOperatorRunTerminalToken,
} from "#veryfront/agent/service/auth.ts";
import { prepareDeclarativeConfigContext } from "#veryfront/config/declarative-evaluator.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { isProviderReplayCheckpointEmissionEnabled } from "#veryfront/agent/hosted/chat-preparation.ts";
import { getServerResolvedProviderReplayCheckpoints } from "#veryfront/agent/hosted/runtime-request-config.ts";
import {
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_STOP_TOKEN_HEADER,
  INGRESS_RUN_TERMINAL_TOKEN_HEADER,
  readIngressCredential,
  readInvocationIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { runWithoutRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  type HostedKnowledgeSourceScope,
  runWithHostedKnowledgeSource,
} from "#veryfront/knowledge/hosted-source-scope.ts";
import { createSourceReleaseKnowledgeLister } from "#veryfront/knowledge/source-release-files.ts";
import type {
  SourceSnapshotFingerprintOptions,
  SourceSnapshotFreshnessOptions,
} from "#veryfront/platform/adapters/base.ts";
import { createRunScopedProviderReplayCheckpointPersister } from "#veryfront/internal-agents/provider-replay-checkpoint-persister.ts";
import { getAgentRuntimeMarkdownDiscoveryPaths } from "#veryfront/discovery/project-discovery-config.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import {
  type AdmittedDispatch,
  cancelBody,
  claimAccountAgentDispatchAdmission,
  type ClaimRunAdmission,
  type DeadlineGuard,
  ownFunction,
  requireAdmittedDispatch,
  sameProjectId,
  servesAccountAgentProtocolV2,
} from "./account-agent-protocol.ts";

const cacheSpaces = claimCacheSpaces();

export interface AgentStreamHandlerDeps
  extends RuntimeAgentDiscoveryDeps, RuntimeAgentStreamExecutionDeps {
  resolveRuntimeOwnerInvokeUrl?: typeof resolveRuntimeOwnerInvokeUrl;
  getLocalTools?: (agentId: string) => RuntimeAgentStreamExecutionDeps["localTools"];
  loadAgentSourceEnvironment?: AgentSourceEnvironmentLoader;
  normalizeSourceIntegrationPolicy?: typeof normalizeSourceIntegrationPolicy;
  createRunScopedProviderReplayCheckpointPersister?:
    typeof createRunScopedProviderReplayCheckpointPersister;
  verifyRunTerminalToken?: (
    input: { token: string; projectId: string; runId: string },
  ) => Promise<boolean>;
  claimRunAdmission?: ClaimRunAdmission;
}

type AgentSourceTargetIdentity = Pick<
  InternalAgentStreamRequest,
  | "runtimeTargetKind"
  | "runtimeTargetEnvironmentId"
  | "runtimeTargetBranchId"
  | "executionEnvironmentId"
  | "sourceTargetEnvironmentId"
  | "sourceTargetBranchId"
>;

export type AgentSourceEnvironmentLoader = (
  ctx: HandlerContext,
  sourceContext: RuntimeAgentSourceContext,
  targetIdentity: AgentSourceTargetIdentity,
  apiAuthToken: string,
  signal?: AbortSignal,
) => Promise<Record<string, string>>;

const defaultDeps: AgentStreamHandlerDeps = {
  ...defaultChannelInvokeDeps,
  sessionManager: agentRunSessionManager,
  resolveRuntimeOwnerInvokeUrl,
  loadAgentSourceEnvironment: resolveAgentSourceEnvironment,
  getLocalTools: (agentId) =>
    getDiscoveredHostTools({ agentId }) as RuntimeAgentStreamExecutionDeps["localTools"],
  providerReplayCheckpointEmissionEnabled: isProviderReplayCheckpointEmissionEnabled(),
  createRunScopedProviderReplayCheckpointPersister,
  verifyRunTerminalToken: verifyOperatorRunTerminalToken,
};
const logger = serverLogger.component("agent-stream-handler");
const createInvocationNamespace = crypto.randomUUID.bind(crypto);
const IntrinsicReflectApply = Reflect.apply;
const EncodeURIComponent = encodeURIComponent;
const HeadersForEach = Headers.prototype.forEach;
const HeadersSet = Headers.prototype.set;
const HeadersGet = Headers.prototype.get;
const HeadersHas = Headers.prototype.has;
const RegExpExec = RegExp.prototype.exec;
const SseContentType = /^\s*text\/event-stream\s*(?:;|$)/i;

const JsonParse = JSON.parse;
const TrustedInternalAgentStreamRequestSchema = getInternalAgentStreamRequestSchema();
const TrustedInternalAgentStreamRequestParse = TrustedInternalAgentStreamRequestSchema.parse;
const ObjectPrototypeIsPrototypeOf = Object.prototype.isPrototypeOf;
const FSAdapterWrapperPrototype = FSAdapterWrapper.prototype;
const FSAdapterWrapperRunWithContext = FSAdapterWrapperPrototype.runWithContext;
const MultiProjectFSAdapterPrototype = MultiProjectFSAdapter.prototype;
const MultiProjectFSAdapterRunWithContext = MultiProjectFSAdapterPrototype.runWithContext;
const SessionManagerPrototype = AgentRunSessionManager.prototype;
const SessionManagerCancelRun = SessionManagerPrototype.cancelRun;

/**
 * Bind run cancellation before project code runs. The host session manager
 * uses its class method captured at load, so a project that replaces
 * `cancelRun` on the shared instance cannot keep a run alive past its deadline.
 */
export function captureRunCanceller(
  sessionManager: AgentStreamHandlerDeps["sessionManager"],
): (runId: string) => void {
  if (
    IntrinsicReflectApply(ObjectPrototypeIsPrototypeOf, SessionManagerPrototype, [sessionManager])
  ) {
    return (runId) => {
      IntrinsicReflectApply(SessionManagerCancelRun, sessionManager, [runId]);
    };
  }
  const cancelRun = sessionManager.cancelRun;
  return (runId) => {
    IntrinsicReflectApply(cancelRun, sessionManager, [runId]);
  };
}

/** The shared manager's canceller, bound at load before any project code runs. */
const cancelSharedManagerRun = captureRunCanceller(agentRunSessionManager);

/** VeryfrontError.cause is `unknown` and is often a plain string. */
function describeErrorCause(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (cause instanceof Error) return cause.message;
  return typeof cause === "string" ? cause : String(cause);
}
const RUN_EXECUTE_PATH_REGEX = /^\/api\/control-plane\/runs\/([^/]+)\/execute$/;
const RUN_STREAM_PATH_REGEX = /^\/api\/control-plane\/runs\/([^/]+)\/stream$/;
const STUDIO_RUNTIME_REMOTE_TOOL_NAMES = new Set<string>(
  [
    "studio_suggestions",
    "studio_todo_write",
    "studio_panel_control",
    "studio_open_project",
    "studio_display_media",
    "studio_capture_screenshot",
  ] as const,
);

// Per-environment env var cache shared across all agent stream requests (60s TTL)
const _agentEnvVarCache = new EnvironmentVariableCache(
  ({ environmentId, token, projectSlug }, signal) => {
    return fetchProjectEnvVars(
      resolveVeryfrontApiBaseUrlFromHostEnv(),
      projectSlug,
      environmentId,
      token,
      signal,
    );
  },
  60_000,
  100,
  { markFailureReplays: true },
);

const _environmentIdentityResolver = new ProjectEnvironmentIdentityResolver();

function mergeAllowedRemoteTools(
  current: RuntimeRemoteToolConfig["__vfAllowedRemoteTools"],
  requestedToolNames: string[],
): string[] {
  const allowed = new Set(
    Array.isArray(current) && current.every((toolName) => typeof toolName === "string")
      ? current
      : [],
  );
  for (const toolName of requestedToolNames) {
    allowed.add(toolName);
  }
  return markProjectToolSelection([...allowed].sort(compareStrings), current);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeForwardedRuntimeAllowedTools(input: {
  forwardedProps?: Record<string, unknown>;
  availableToolNames: string[];
  sourceAuthorizesAllTools: boolean;
  sourceAuthorizedToolNames: ReadonlySet<string>;
  aliasedCanonicalToolNames: ReadonlySet<string>;
  allowedStudioRuntimeToolNames: ReadonlySet<string>;
}): Record<string, unknown> | undefined {
  const forwardedProps = input.forwardedProps;
  if (!isRecord(forwardedProps)) {
    return forwardedProps;
  }

  const runtimeOverrides = isRecord(forwardedProps.runtimeOverrides)
    ? forwardedProps.runtimeOverrides
    : null;
  if (!runtimeOverrides) {
    return forwardedProps;
  }

  const nextRuntimeOverrides: Record<string, unknown> = { ...runtimeOverrides };
  let sanitized = false;

  const allowedTools = runtimeOverrides.allowedTools;
  if (
    Object.hasOwn(runtimeOverrides, "allowedTools") &&
    Array.isArray(allowedTools) &&
    allowedTools.every((toolName) => typeof toolName === "string")
  ) {
    const availableToolNames = new Set(input.availableToolNames);
    // Platform remote tools are gated separately by the child agent config in
    // withVeryfrontPlatformRemoteTools. Studio-only runtime tool names are
    // preserved only when the resolved agent config itself declares the tool for
    // a Studio-capable client; self-asserted Studio client metadata alone never
    // widens the forwarded allowlist. Every other forwarded name must be covered
    // by the source-resolved agent configuration: a `tools: true` selector
    // authorizes the scoped catalog (still bounded downstream by the source
    // integration policy), while explicit tool maps authorize their non-disabled
    // entries under both local and canonical remote names.
    const sanitizedAllowedTools = allowedTools.filter((toolName) => {
      if (STUDIO_RUNTIME_REMOTE_TOOL_NAMES.has(toolName)) {
        return availableToolNames.has(toolName) ||
          input.allowedStudioRuntimeToolNames.has(toolName);
      }
      return availableToolNames.has(toolName) ||
        input.sourceAuthorizesAllTools ||
        input.sourceAuthorizedToolNames.has(toolName);
    });
    if (sanitizedAllowedTools.length !== allowedTools.length) {
      nextRuntimeOverrides.allowedTools = sanitizedAllowedTools;
      sanitized = true;
    }
  }

  // An aliased source tool is only callable through its local alias: the
  // canonical remote name stays authorized so the runtime's canonical
  // allowlist keeps the materialized alias, but the forwarded fallback
  // definition for that canonical name must not be exposed as a second
  // callable tool that would bypass the configured alias.
  const forwardedDefinitions = runtimeOverrides.integrationToolDefinitions;
  if (Array.isArray(forwardedDefinitions) && input.aliasedCanonicalToolNames.size > 0) {
    const sanitizedDefinitions = forwardedDefinitions.filter((definition) =>
      !(isRecord(definition) && typeof definition.name === "string" &&
        input.aliasedCanonicalToolNames.has(definition.name))
    );
    if (sanitizedDefinitions.length !== forwardedDefinitions.length) {
      nextRuntimeOverrides.integrationToolDefinitions = sanitizedDefinitions;
      sanitized = true;
    }
  }

  if (!sanitized) {
    return forwardedProps;
  }

  const nextForwardedProps: Record<string, unknown> = {
    ...forwardedProps,
    runtimeOverrides: nextRuntimeOverrides,
  };
  if (Object.keys(nextRuntimeOverrides).length === 0) {
    delete nextForwardedProps.runtimeOverrides;
  }

  return Object.keys(nextForwardedProps).length > 0 ? nextForwardedProps : undefined;
}

function getAgentDeclaredToolNames(agent: Agent): {
  declaredToolNames: Set<string>;
  aliasedCanonicalToolNames: Set<string>;
} {
  const declaredToolNames = new Set<string>();
  const aliasedCanonicalToolNames = new Set<string>();
  const tools = agent.config.tools;
  if (!isRecord(tools)) {
    return { declaredToolNames, aliasedCanonicalToolNames };
  }
  for (const [toolName, entry] of Object.entries(tools)) {
    // `false` disables the tool explicitly; a disabled entry never authorizes
    // a forwarded allowlist name.
    if (entry === false) {
      continue;
    }
    declaredToolNames.add(toolName);
    // Aliased source tools are keyed by their local alias while forwarded
    // allowlists and remote execution use the canonical remote name carried by
    // trusted provenance; authorize both spellings of the same declared tool,
    // but record canonical names that only exist behind an alias so their
    // forwarded fallback definitions can be suppressed.
    const canonicalRemoteToolName = getRemoteToolProvenance(entry);
    if (canonicalRemoteToolName !== undefined) {
      declaredToolNames.add(canonicalRemoteToolName);
      if (
        canonicalRemoteToolName !== toolName &&
        !(Object.hasOwn(tools, canonicalRemoteToolName) &&
          tools[canonicalRemoteToolName] !== false)
      ) {
        aliasedCanonicalToolNames.add(canonicalRemoteToolName);
      }
    }
  }
  return { declaredToolNames, aliasedCanonicalToolNames };
}

function sanitizeRuntimeRunAgentInput(
  input: RuntimeRunAgentInput,
  agent: Agent,
): RuntimeRunAgentInput {
  const clientProfile = resolveRuntimeClientProfile(input.forwardedProps);
  const { declaredToolNames, aliasedCanonicalToolNames } = getAgentDeclaredToolNames(agent);

  return {
    ...input,
    forwardedProps: sanitizeForwardedRuntimeAllowedTools({
      forwardedProps: input.forwardedProps,
      availableToolNames: input.tools.map((tool) => tool.name),
      sourceAuthorizesAllTools: agent.config.tools === true,
      sourceAuthorizedToolNames: declaredToolNames,
      aliasedCanonicalToolNames,
      allowedStudioRuntimeToolNames: clientAllowsStudioMcp(clientProfile)
        ? declaredToolNames
        : new Set(),
    }),
  };
}

function getVeryfrontApiMcpPolicy(agent: Agent): {
  allowAll: boolean;
  requestedToolNames: string[];
  deniedToolNames: Set<string>;
} {
  const requestedToolNames = new Set<string>();
  const deniedToolNames = new Set<string>();
  let allowAll = false;

  for (const server of agent.config.mcpServers ?? []) {
    if (!("kind" in server) || server.kind !== "veryfront-api") {
      continue;
    }
    for (const toolName of server.toolPolicy?.deny ?? []) {
      deniedToolNames.add(toolName);
    }
    if (server.toolPolicy?.allow) {
      for (const toolName of server.toolPolicy.allow) {
        requestedToolNames.add(toolName);
      }
    } else {
      allowAll = true;
    }
  }

  // A policy entry for either name of a renamed platform tool covers that tool
  // under both names, for denials as well as selections.
  return {
    allowAll,
    requestedToolNames: withRenamedPlatformToolNames([...requestedToolNames]),
    deniedToolNames: new Set(withRenamedPlatformToolNames([...deniedToolNames])),
  };
}

function hasVeryfrontPlatformRemoteToolSource(
  remoteTools: RemoteToolSource[] | undefined,
): boolean {
  return remoteTools?.some((source) => source.id === VERYFRONT_API_MCP_SOURCE_ID) ??
    false;
}

/**
 * Environment label bound to one agent source.
 *
 * A bare release carries no authoritative environment identity, so it is
 * evaluated under the `release` label against an empty environment and never
 * inherits production secrets by convention.
 */
function buildAgentSourceEnvironmentName(sourceContext: RuntimeAgentSourceContext): string {
  switch (sourceContext.type) {
    case "branch":
      return "preview";
    case "environment":
      return sourceContext.environmentName;
    case "release":
      return "release";
  }
}

/**
 * Load the project environment this agent source may read.
 *
 * Branch sources read only the execution environment bound by the signed
 * control-plane invocation. Unbound branches and bare releases receive no
 * project variables. Named sources retain their exact release-bound target.
 */
function sourceEnvironmentIdOf(target: AgentSourceTargetIdentity): string | null | undefined {
  return target.sourceTargetEnvironmentId === undefined &&
      target.runtimeTargetKind === "environment"
    ? target.runtimeTargetEnvironmentId
    : target.sourceTargetEnvironmentId;
}

function sourceBranchIdOf(target: AgentSourceTargetIdentity): string | null | undefined {
  return target.sourceTargetBranchId === undefined && target.runtimeTargetKind === "preview_branch"
    ? target.runtimeTargetBranchId
    : target.sourceTargetBranchId;
}

async function resolveAgentSourceEnvironment(
  ctx: HandlerContext,
  sourceContext: RuntimeAgentSourceContext,
  targetIdentity: AgentSourceTargetIdentity,
  apiAuthToken: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  if (sourceContext.type === "release") return {};
  if (!ctx.projectSlug) {
    throw INVALID_ARGUMENT.create({
      detail: "Agent source environment requires a canonical project identity",
    });
  }
  if (sourceContext.type === "branch") {
    const environmentId = targetIdentity.executionEnvironmentId;
    if (!environmentId) return {};
    return await _agentEnvVarCache.get({
      environmentId,
      token: apiAuthToken,
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
    });
  }
  const sourceEnvironmentId = sourceEnvironmentIdOf(targetIdentity);
  if (!sourceEnvironmentId) {
    throw INVALID_ARGUMENT.create({
      detail: "Named agent source requires an exact signed environment target",
    });
  }

  const environmentId = await _environmentIdentityResolver.resolveNamedForActiveRelease(
    {
      apiBaseUrl: resolveVeryfrontApiBaseUrlFromHostEnv(),
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      token: apiAuthToken,
      environmentName: sourceContext.environmentName,
      expectedEnvironmentId: sourceEnvironmentId,
      expectedReleaseId: sourceContext.releaseId,
    },
    signal,
  );

  return await _agentEnvVarCache.get({
    environmentId,
    token: apiAuthToken,
    projectSlug: ctx.projectSlug,
    projectId: ctx.projectId,
  });
}

/**
 * Load config for an exact agent source.
 *
 * This runs only on a shared multi-project runtime (see
 * {@link AgentStreamHandler.withAgentSourceContext}), so the source is
 * untrusted and is evaluated declaratively, bound to the same source and
 * environment the run itself will use.
 */
async function resolveAgentSourceConfig(
  ctx: HandlerContext,
  sourceContext: RuntimeAgentSourceContext,
  environment: Record<string, string>,
  assertCurrent?: () => Promise<void>,
): Promise<VeryfrontConfig> {
  const cacheKey = ctx.projectId ?? ctx.projectSlug;
  if (!cacheKey) {
    throw new Error("Explicit agent source requires a project identity");
  }
  await refreshAgentSourceSnapshot(
    ctx.adapter.fs as SourceContextFsWrapper,
    "agent-source-config",
  );
  await assertCurrent?.();
  return await getHostedConfig(ctx.projectDir, ctx.adapter, {
    cacheKey,
    sourceContext: buildAgentSourceRunOptions(sourceContext),
    preparedContext: await prepareDeclarativeConfigContext({
      environmentName: buildAgentSourceEnvironmentName(sourceContext),
      environment,
    }),
    validationBoundary: (validate) =>
      runWithoutRequestContext(withoutVerifiedCacheApiCredential(validate)),
  });
}

function isPlatformToolDeniedByAgent(
  agent: Agent,
  toolName: string,
): boolean {
  const configuredTools = agent.config.tools;
  if (!isRecord(configuredTools)) return false;
  const legacyName = platformMcpLegacyName(toolName);
  const canonicalName = legacyName.includes("__") ? legacyName : `veryfront__${legacyName}`;
  if (configuredTools[canonicalName] === false) return true;
  const projectTool = resolveVisibleRegistryTool(legacyName, agent.id);
  if (!projectTool && configuredTools[legacyName] === false) return true;
  // A `false` entry for either name of a renamed platform tool denies the
  // platform tool under both names. A project tool that carries the written
  // name is denied by that entry as well, so the entry never leaves the
  // platform tool enabled.
  const renamedName = renamedPlatformToolNameCounterpart(legacyName);
  return renamedName !== undefined &&
    (configuredTools[legacyName] === false || configuredTools[renamedName] === false ||
      configuredTools[`veryfront__${renamedName}`] === false);
}

/** The control plane's finalize credential, validated like the other signed run credentials. */
function readRunTerminalToken(req: Request): string | null {
  const value = readIngressCredential(req, INGRESS_RUN_TERMINAL_TOKEN_HEADER);
  if (value === null) return null;
  try {
    return requireInferenceProviderCredential(value, "Run terminal token header");
  } catch {
    throw new ControlPlaneRequestError(400, "INVALID_RUN_TERMINAL_TOKEN");
  }
}

async function verifiedCanonicalRunId(
  input: {
    token: string | null;
    projectId: string | undefined;
    publicRunId: string;
    verify: AgentStreamHandlerDeps["verifyRunTerminalToken"];
  },
): Promise<string | undefined> {
  if (!input.token || !input.projectId || !input.verify) return undefined;
  try {
    if (
      await input.verify({
        token: input.token,
        projectId: input.projectId,
        runId: input.publicRunId,
      }) !== true
    ) return undefined;
    return terminalRoute(input.token, input.publicRunId).id;
  } catch {
    return undefined;
  }
}

/**
 * @internal Authored project tools may treat the run ID as authority only after the
 * terminal capability verified this run for the same project the tools execute in.
 */
export function bindsAuthoredToolRun(input: {
  currentRunId: string | undefined;
  terminalProjectId: string | undefined;
  sandboxProjectId: string | null;
}): boolean {
  return input.currentRunId !== undefined && !!input.sandboxProjectId &&
    input.sandboxProjectId === input.terminalProjectId;
}

function requestedProgrammaticPlatformNames(
  input: Parameters<typeof withVeryfrontPlatformRemoteTools>[0],
): string[] {
  const platformServerEnabled = input.agent.config.mcpServers === undefined ||
    input.agent.config.mcpServers.some((server) => server.kind === "veryfront-api");
  return platformServerEnabled && input.programmaticPlatformRunId &&
      input.captureProgrammaticPlatformSource
    ? [...new Set(input.programmaticPlatformToolNames ?? [])]
    : [];
}

function includeRequestedPlatformAliases(
  platformToolDefinitions: ToolDefinition[],
  requestedToolNames: string[],
  input: Parameters<typeof withVeryfrontPlatformRemoteTools>[0],
): void {
  for (const { name: wireName } of platformToolDefinitions) {
    const legacyName = platformMcpLegacyName(wireName);
    const canonicalName = `veryfront__${legacyName}`;
    if (!requestedToolNames.includes(canonicalName) && !requestedToolNames.includes(legacyName)) {
      continue;
    }
    if (!requestedToolNames.includes(canonicalName)) requestedToolNames.push(canonicalName);
    if (
      !resolveVisibleRegistryTool(legacyName, input.agent.id) &&
      !requestedToolNames.includes(legacyName)
    ) {
      requestedToolNames.push(legacyName);
    }
  }
}

export async function withVeryfrontPlatformRemoteTools(input: {
  /** Canonical identity supplied by the host runtime, never model arguments. */
  currentRunId?: string;
  agent: Agent;
  token?: string | null;
  projectId?: string | null;
  availableToolNames?: string[];
  /** Host-only names derived from the original private run proof, never model configuration. */
  programmaticPlatformToolNames?: readonly string[];
  programmaticPlatformRunId?: string;
  captureProgrammaticPlatformSource?: (source: RemoteToolSource) => void;
  terminalAuthority?: { token: string; runId: string } | null;
  fileWriterToken?: string | null;
  /** The verified dispatched run the writer token was issued for, never model arguments. */
  fileWriterRunId?: string | null;
  /** Retain the created platform source so the caller releases its sessions after the run. */
  ownRemoteToolSource?: (source: RemoteToolSource) => RemoteToolSource;
}): Promise<Agent> {
  const veryfrontApiMcpPolicy = getVeryfrontApiMcpPolicy(input.agent);
  const implicitlyRequestedToolNames = input.agent.config.mcpServers === undefined
    ? getRequestedUnresolvedBooleanToolNames({
      tools: input.agent.config.tools,
      agentId: input.agent.id,
      availableToolNames: input.availableToolNames,
    })
    : [];
  const requestedToolNames = withRenamedPlatformToolNames(implicitlyRequestedToolNames).concat(
    veryfrontApiMcpPolicy.requestedToolNames,
  );
  const programmaticNames = requestedProgrammaticPlatformNames(input);
  if (
    (!veryfrontApiMcpPolicy.allowAll && requestedToolNames.length === 0 &&
      programmaticNames.length === 0) ||
    !input.token ||
    !input.projectId
  ) {
    return input.agent;
  }

  const apiUrl = input.fileWriterToken
    ? resolveHostOwnedSourceApiBaseUrl()
    : resolveVeryfrontApiBaseUrlFromHostEnv();
  // The writer binds to the dispatched run whether or not a terminal authority
  // exists. Two run identities that disagree leave it unbound.
  const writerRunId = input.fileWriterRunId || input.terminalAuthority?.runId;
  const writerRunIsBound = !!writerRunId &&
    (!input.terminalAuthority || input.terminalAuthority.runId === writerRunId);
  const createdPlatformSource = createRunPlatformToolSource(
    {
      id: VERYFRONT_API_MCP_SOURCE_ID,
      endpoint: `${apiUrl}/mcp`,
      headers: { Authorization: `Bearer ${input.token}` },
    },
    input.terminalAuthority ?? null,
    undefined,
    input.fileWriterToken
      ? {
        apiBaseUrl: apiUrl,
        token: input.fileWriterToken,
        // Only the dispatched run's own project calls carry its writer authority.
        ...(writerRunIsBound ? { runId: writerRunId, projectId: input.projectId } : {}),
      }
      : null,
  );
  const platformRemoteToolSource = input.ownRemoteToolSource?.(createdPlatformSource) ??
    createdPlatformSource;
  let platformToolDefinitions: ToolDefinition[] | null = null;
  try {
    platformToolDefinitions = await platformRemoteToolSource.listTools({
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
  } catch (error) {
    logger.warn("Unable to discover Veryfront platform MCP tools", {
      projectId: input.projectId ?? undefined,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!platformToolDefinitions) {
    return input.agent;
  }

  const platformCatalog = createPlatformMcpCatalogSource(
    platformRemoteToolSource,
    platformToolDefinitions,
    { runId: input.currentRunId, runIdBindsToolAuthorization: true },
  );
  platformToolDefinitions = platformCatalog.definitions;
  includeRequestedPlatformAliases(platformToolDefinitions, requestedToolNames, input);

  const platformToolNames = new Set(platformToolDefinitions.map((tool) => tool.name));
  const requestedPlatformToolNames =
    (veryfrontApiMcpPolicy.allowAll ? [...platformToolNames] : requestedToolNames).filter((
      toolName,
    ) =>
      platformToolNames.has(toolName) &&
      !isPlatformToolDeniedByAgent(input.agent, toolName) &&
      !veryfrontApiMcpPolicy.deniedToolNames.has(toolName) &&
      !veryfrontApiMcpPolicy.deniedToolNames.has(platformMcpLegacyName(toolName)) &&
      !veryfrontApiMcpPolicy.deniedToolNames.has(`veryfront__${platformMcpLegacyName(toolName)}`)
    );
  // A verified dependency on either name of a renamed platform tool reaches the
  // tool under the name the trusted catalog lists. The declaration and the
  // grant were checked on the declared name before it arrived here.
  const listedProgrammaticNames = [
    ...new Set(
      programmaticNames.map((toolName) =>
        resolveRenamedPlatformToolName(toolName, (name) => platformToolNames.has(name))
      ),
    ),
  ];
  const admittedProgrammaticNames = listedProgrammaticNames.filter((toolName) =>
    platformToolNames.has(toolName) &&
    !isPlatformToolDeniedByAgent(input.agent, toolName) &&
    !veryfrontApiMcpPolicy.deniedToolNames.has(toolName) &&
    !veryfrontApiMcpPolicy.deniedToolNames.has(platformMcpLegacyName(toolName)) &&
    !veryfrontApiMcpPolicy.deniedToolNames.has(`veryfront__${platformMcpLegacyName(toolName)}`)
  );
  if (admittedProgrammaticNames.length > 0) {
    const source = markTrustedPlatformSource(bindRemoteToolSourceToProject(
      wrapRemoteToolSourceWithMcpPolicy(platformCatalog.source, {
        allow: admittedProgrammaticNames,
      }),
      input.projectId,
    ));
    const runId = input.programmaticPlatformRunId!;
    const projectId = input.projectId;
    const authToken = input.token;
    const agentId = input.agent.id;
    // Capture privately before returning model configuration. Preserve private
    // terminal control symbols while pinning the source's credential owner.
    input.captureProgrammaticPlatformSource?.(markTrustedPlatformSource({
      id: source.id,
      listTools: async (context) => {
        readSignal(context)?.throwIfAborted();
        const tools = await source.listTools({
          projectId,
          runId,
          authToken,
          agentId,
          ...signalFields(readSignal(context)),
        });
        readSignal(context)?.throwIfAborted();
        return tools;
      },
      executeTool: async (name, args, context) => {
        if (isTerminalRunToolName(name) && context?.runId !== runId) {
          throw PERMISSION_DENIED.create({
            detail: "Terminal tool context does not match the source run",
          });
        }
        return await source.executeTool(
          name,
          args,
          inheritTerminalRunControl(context, {
            ...context,
            projectId,
            runId,
            authToken,
            agentId,
            runIdBindsToolAuthorization: true,
          }),
        );
      },
    }));
  }
  const runtimeRemoteToolConfig = input.agent.config as Agent["config"] & RuntimeRemoteToolConfig;
  const remoteTools = runtimeRemoteToolConfig.__vfRemoteToolSources ?? [];
  const platformRemoteToolSources =
    (!veryfrontApiMcpPolicy.allowAll && requestedToolNames.length === 0) ||
      hasVeryfrontPlatformRemoteToolSource(remoteTools)
      ? []
      : [
        markTrustedPlatformSource(bindRemoteToolSourceToProject(
          wrapRemoteToolSourceWithMcpPolicy(
            platformCatalog.source,
            { allow: requestedPlatformToolNames },
          ),
          input.projectId,
        )),
      ];

  const mcpServers = input.agent.config.mcpServers?.map((server) =>
    server.kind === "veryfront-api"
      ? { ...server, toolPolicy: withPlatformMcpPolicyAliases(server.toolPolicy) }
      : server
  );
  const runtimeConfig: Agent["config"] & RuntimeRemoteToolConfig = {
    ...input.agent.config,
    ...(mcpServers === undefined ? {} : { mcpServers }),
    __vfAllowedRemoteTools: mergeAllowedRemoteTools(
      runtimeRemoteToolConfig.__vfAllowedRemoteTools,
      requestedPlatformToolNames,
    ),
    __vfRemoteToolSources: [...remoteTools, ...platformRemoteToolSources],
  };

  return {
    ...input.agent,
    config: runtimeConfig,
  };
}

/**
 * Apply the project's inline MCP servers policy the API forwards as `runtimeOverrides.inlineMcpServers`. Anything but
 * `allowed` blocks: the run connects to none of the agent's own HTTP `mcpServers`, and neither does any agent it
 * invokes. Absent keeps the agent as is, for an API that does not send the policy yet.
 */
export function withForwardedInlineMcpServersPolicy(
  agent: Agent,
  forwardedProps: Record<string, unknown> | undefined,
): Agent {
  const runtimeOverrides = forwardedProps?.runtimeOverrides;
  if (
    !isRecord(runtimeOverrides) || !Object.hasOwn(runtimeOverrides, "inlineMcpServers") ||
    runtimeOverrides.inlineMcpServers === "allowed"
  ) {
    return agent;
  }
  const config: Agent["config"] & RuntimeRemoteToolConfig = {
    ...agent.config,
    __vfInlineMcpServersBlocked: true,
  };
  return { ...agent, config };
}

function isExplicitStudioMcpServer(
  server: AgentMcpServerConfig,
): server is AgentMcpServerConfig & AgentServiceVeryfrontStudioMcpServerConfig {
  return server.kind === "veryfront-studio";
}

function withoutOptionalStudioMcpServers(agent: Agent): Agent {
  const skippedToolNames = new Set<string>();
  let skippedOptionalStudio = false;
  const mcpServers = agent.config.mcpServers?.filter((server) => {
    if (isExplicitStudioMcpServer(server) && server.required === false) {
      skippedOptionalStudio = true;
      for (
        const toolName of withPlatformMcpToolNameAliases(server.toolPolicy?.allow ?? [])
      ) skippedToolNames.add(toolName);
      return false;
    }
    return true;
  });
  const unchangedServers = mcpServers?.length === agent.config.mcpServers?.length;
  if (unchangedServers) return agent;
  const runtimeConfig = agent.config as Agent["config"] & RuntimeRemoteToolConfig;
  const unavailableNames = [
    ...(runtimeConfig.__vfUnavailableOptionalRemoteToolNames ?? []),
    ...skippedToolNames,
  ];
  const unavailablePrefixes = skippedOptionalStudio
    ? [
      ...(runtimeConfig.__vfUnavailableOptionalRemoteToolPrefixes ?? []),
      VERYFRONT_STUDIO_TOOL_PREFIX,
      VERYFRONT_CANONICAL_STUDIO_TOOL_PREFIX,
    ]
    : runtimeConfig.__vfUnavailableOptionalRemoteToolPrefixes;
  return {
    ...agent,
    config: {
      ...agent.config,
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(unavailableNames.length > 0
        ? { __vfUnavailableOptionalRemoteToolNames: [...new Set(unavailableNames)] }
        : {}),
      ...(unavailablePrefixes && unavailablePrefixes.length > 0
        ? { __vfUnavailableOptionalRemoteToolPrefixes: [...new Set(unavailablePrefixes)] }
        : {}),
    },
  };
}

type ResolvedStudioSource = {
  policy: ReturnType<typeof createMcpToolPolicyGate>;
  remoteConfig: NonNullable<ReturnType<typeof createAgentServiceRemoteMcpConfig>>;
  source: RemoteToolSource;
};

function collectAllowedStudioToolNames(
  resolvedStudioSources: ResolvedStudioSource[],
  definitionsBySource: ToolDefinition[][],
  broadStudioToolNames: Set<string>,
): void {
  for (let index = 0; index < resolvedStudioSources.length; index++) {
    const policy = resolvedStudioSources[index]!.policy;
    const definitions = definitionsBySource[index]!;
    for (const definition of definitions) {
      if (policy.allows(definition.name)) broadStudioToolNames.add(definition.name);
    }
  }
}

function appendMissingStudioSources(
  resolvedStudioSources: ResolvedStudioSource[],
  remoteTools: RemoteToolSource[],
  studioRemoteToolSources: RemoteToolSource[],
): void {
  for (const { remoteConfig, source } of resolvedStudioSources) {
    if (
      !remoteTools.some((source) => source.id === remoteConfig.id) &&
      !studioRemoteToolSources.some((source) => source.id === remoteConfig.id)
    ) {
      studioRemoteToolSources.push(source);
    }
  }
}

async function withExplicitVeryfrontStudioRemoteTools(input: {
  /** Canonical identity supplied by the verified host request, never model arguments. */
  currentRunId?: string;
  agent: Agent;
  token?: string | null;
  projectId?: string | null;
  forwardedProps?: Record<string, unknown>;
  conversationId?: string;
  availableToolNames?: string[];
  /** Retain each created Studio source so the caller releases its sessions after the run. */
  ownRemoteToolSource?: (source: RemoteToolSource) => RemoteToolSource;
}): Promise<Agent> {
  const configuredServers = input.agent.config.mcpServers?.filter(isExplicitStudioMcpServer) ?? [];
  if (configuredServers.length === 0) return input.agent;

  const required = configuredServers.some((server) => server.required !== false);
  const clientProfile = resolveRuntimeClientProfile(input.forwardedProps);
  const studioMcpUrl = getHostEnv("VERYFRONT_STUDIO_MCP_URL")?.trim();
  if (!clientAllowsStudioMcp(clientProfile)) {
    if (!required) return withoutOptionalStudioMcpServers(input.agent);
    throw PERMISSION_DENIED.create({
      detail: "Studio MCP tools require an authorized Studio client profile.",
    });
  }
  if (!studioMcpUrl && !required) return withoutOptionalStudioMcpServers(input.agent);
  if (!input.token) {
    throw AUTHENTICATION_REQUIRED.create({
      detail: "Studio MCP tools require a request-scoped API token.",
    });
  }

  if (!studioMcpUrl) {
    throw CONFIG_INVALID.create({
      detail: "Required Studio MCP tools require a configured Studio transport.",
    });
  }

  let requestedStudioToolNames = getRequestedUnresolvedBooleanToolNames({
    tools: input.agent.config.tools,
    agentId: input.agent.id,
    availableToolNames: input.availableToolNames,
  }).filter((toolName) =>
    configuredServers.some((server) =>
      createMcpToolPolicyGate(withPlatformMcpPolicyAliases(server.toolPolicy)).allows(toolName)
    )
  );

  const runtimeConfig = input.agent.config as Agent["config"] & RuntimeRemoteToolConfig;
  const remoteTools = runtimeConfig.__vfRemoteToolSources ?? [];
  const studioRemoteToolSources: RemoteToolSource[] = [];
  const broadStudioToolNames = new Set<string>();
  const resolvedStudioSources: ResolvedStudioSource[] = [];
  const ownStudioSource = (source: RemoteToolSource) =>
    input.ownRemoteToolSource?.(source) ?? source;
  for (const server of configuredServers) {
    const remoteConfig = createAgentServiceRemoteMcpConfig({
      server,
      authToken: input.token,
      apiMcpUrl: "",
      studioMcpUrl,
      clientProfile,
      getProjectId: () => input.projectId ?? null,
      conversationId: input.conversationId,
      defaultSourceId: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    });
    if (!remoteConfig) continue;
    resolvedStudioSources.push({
      policy: createMcpToolPolicyGate(withPlatformMcpPolicyAliases(server.toolPolicy)),
      remoteConfig,
      source: createLivePlatformMcpSource(
        ownStudioSource(createPlatformRemoteMCPToolSource(remoteConfig)),
        {
          runId: input.currentRunId,
          runIdBindsToolAuthorization: true,
        },
      ),
    });
  }
  if (resolvedStudioSources.length === 0) return input.agent;

  if (input.agent.config.tools === true) {
    const discoveries = resolvedStudioSources.map(async ({ source }) => {
      try {
        return await source.listTools({
          ...(input.projectId ? { projectId: input.projectId } : {}),
        });
      } catch (error) {
        logger.warn("Unable to discover Veryfront Studio MCP tools", {
          projectId: input.projectId ?? undefined,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    });
    const definitionsBySource = await Promise.all(discoveries);
    collectAllowedStudioToolNames(resolvedStudioSources, definitionsBySource, broadStudioToolNames);
  }

  appendMissingStudioSources(resolvedStudioSources, remoteTools, studioRemoteToolSources);
  if (input.agent.config.tools === true) {
    requestedStudioToolNames = [...broadStudioToolNames].sort(compareStrings);
  }

  const shouldSetAllowedRemoteTools = requestedStudioToolNames.length > 0 ||
    runtimeConfig.__vfAllowedRemoteTools !== undefined || input.agent.config.tools === true;

  return {
    ...input.agent,
    config: {
      ...input.agent.config,
      ...(shouldSetAllowedRemoteTools
        ? {
          __vfAllowedRemoteTools: mergeAllowedRemoteTools(
            runtimeConfig.__vfAllowedRemoteTools,
            requestedStudioToolNames,
          ),
        }
        : {}),
      __vfRemoteToolSources: [...remoteTools, ...studioRemoteToolSources],
    } as Agent["config"],
  };
}

function assertSharedAgentSourceProject(
  ctx: HandlerContext,
  payload: InternalAgentStreamRequest,
): void {
  if (
    payload.sourceProject && (
      payload.sourceProject.projectId !== ctx.projectId ||
      payload.sourceProject.projectSlug !== ctx.projectSlug
    )
  ) {
    throw PERMISSION_DENIED.create({
      detail: "Shared agent source does not match the authenticated runtime project",
    });
  }
}

function knownAgentStreamFailureResponse(
  error: unknown,
  builder: ResponseBuilder,
): Response | null {
  if (error instanceof InternalAgentRequestBodyTooLargeError) {
    return builder.json({ error: error.message }, error.status);
  }

  if (error instanceof ControlPlaneRequestError) {
    return builder.json({ error: error.message }, error.status);
  }

  if (error instanceof SyntaxError) {
    return builder.json({ error: "Invalid internal agent stream request" }, 400);
  }

  if (
    error instanceof AgentRunAlreadyExistsError ||
    error instanceof RecoveryOwnerAcquisitionConflictError
  ) {
    return builder.json({ error: error.message }, 409);
  }

  if (error instanceof BrokerIngressError) {
    return builder.json({ error: error.errorCode }, error.status);
  }

  if (
    (error instanceof Error && error.name === "ZodError") ||
    error instanceof RuntimeAgentIngressCredentialConflictError
  ) {
    return builder.json({ error: "Invalid internal agent stream request" }, 400);
  }

  return null;
}

function registerAgentStreamRuntimeCredentials(
  runtimeInput: RuntimeRunAgentInput,
  payload: InternalAgentStreamRequest,
  verifiedClaims: Awaited<ReturnType<typeof verifyControlPlaneRequest>>,
  pauseToken: string | null,
): void {
  const inferenceAuthToken = payload.credentials?.inferenceAuthToken;
  if (verifiedClaims && inferenceAuthToken) {
    registerRuntimeInferenceCredential(runtimeInput, inferenceAuthToken);
  }
  if (pauseToken) {
    registerRuntimeManualPause(
      runtimeInput,
      createHostOwnedAgentManualPause({
        runId: payload.runId,
        token: pauseToken,
        // The runtime binds its own lifetime when execution starts.
        signal: undefined,
      }),
    );
  }
}

/**
 * A delegated agent runs as a child of this run only when the control plane
 * verified the request and the run's terminal capability for the project the
 * agent executes in. Without that binding the run starts no child runs.
 */
function registerAgentStreamChildRunAuthority(
  runtimeInput: RuntimeRunAgentInput,
  binding: {
    verifiedClaims: Awaited<ReturnType<typeof verifyControlPlaneRequest>>;
    parentRunId: string | undefined;
    projectId: string | null;
    authToken: string | undefined;
    terminalToken: string | null;
  },
): void {
  if (
    !binding.verifiedClaims || !binding.parentRunId || !binding.projectId || !binding.authToken ||
    !binding.terminalToken
  ) {
    // Presence only: none of these values may reach a log.
    logger.debug("Run has no child run binding; delegate calls will be refused", {
      verifiedRequest: Boolean(binding.verifiedClaims),
      hasParentRunId: Boolean(binding.parentRunId),
      hasProjectId: Boolean(binding.projectId),
      hasAuthToken: Boolean(binding.authToken),
      hasTerminalToken: Boolean(binding.terminalToken),
    });
    return;
  }
  // Both origins come from host configuration, never from request or project input.
  // Child run requests go to the run API; the child's model calls go to the origin
  // this run's own model calls use, which a host can configure separately.
  let apiUrl: string;
  try {
    apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
  } catch (error) {
    // The run's credentials do not leave for this origin, so it starts no child runs.
    logger.warn("Run API origin is not usable for child runs; delegate calls will be refused", {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  registerRuntimeChildRunAuthority(runtimeInput, {
    apiUrl,
    inferenceApiUrl: resolveVeryfrontInferenceApiBaseUrlFromHostEnv(),
    projectId: binding.projectId,
    parentRunId: binding.parentRunId,
    authToken: binding.authToken,
    terminalToken: binding.terminalToken,
  });
}

function assertDiscoveredSourceFingerprint(expected: string, actual: string): void {
  if (actual !== expected) {
    throw createSourceSnapshotChangedError(
      "The branch source changed while project agents were discovered",
    );
  }
}

function resolveRuntimeBaseAgent(
  payload: InternalAgentStreamRequest,
  agent: NonNullable<ReturnType<AgentStreamHandlerDeps["getAgent"]>>,
) {
  return payload.agentConfig
    ? createRuntimeAgentFromMarkdownDefinition(payload.agentConfig)
    : agent;
}

function isSuccessfulAgentEventStream(response: Response): boolean {
  return !!(
    readResponseValue<number>(response, ResponseStatusGet) === 200 &&
    readResponseValue<ReadableStream<Uint8Array> | null>(
      response,
      ResponseBodyGet,
    ) &&
    IntrinsicReflectApply(RegExpExec, SseContentType, [
        IntrinsicReflectApply(
          HeadersGet,
          readResponseValue<Headers>(response, ResponseHeadersGet),
          ["content-type"],
        ) ?? "",
      ]) !== null
  );
}

function resolveTrustedAgentStreamIdentity(
  executionProject: InternalAgentStreamRequest["executionProject"],
  context: HandlerContext,
): TrustedProjectEnvIdentity | undefined {
  if (executionProject) {
    return {
      projectId: executionProject.projectId,
      projectSlug: executionProject.projectSlug,
      environmentId: executionProject.executionEnvironmentId ??
        executionProject.runtimeTargetEnvironmentId ?? undefined,
    };
  }
  if (context.projectId || context.projectSlug || context.environmentId) {
    return {
      projectId: context.projectId,
      projectSlug: context.projectSlug,
      environmentId: context.environmentId,
    };
  }
  return undefined;
}

function buildAgentStreamEnv(input: {
  envVars: Record<string, string>;
  projectSlug?: string | null;
}): Record<string, string> {
  const apiUrl = resolveVeryfrontApiBaseUrlFromHostEnv();
  // Project tools use declared platform operations, including when project
  // variables contain a bearer credential or token-file path.
  const projectEnv = withoutServerOnlyVariables(filterRuntimeProjectEnv(input.envVars));
  return {
    ...projectEnv,
    VERYFRONT_API_URL: apiUrl,
    ...(input.projectSlug ? { VERYFRONT_PROJECT_SLUG: input.projectSlug } : {}),
  };
}

type SourceContextFsWrapper = {
  isMultiProjectMode?: () => boolean;
  runWithContext?: <R>(
    slug: string,
    token: string,
    fn: () => Promise<R>,
    projectId?: string,
    options?: {
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    },
  ) => Promise<R>;
  ensureSourceSnapshotFresh?: (
    reason?: string,
    options?: SourceSnapshotFreshnessOptions,
  ) => Promise<void>;
  sourceSnapshotFreshnessOptionsVersion?: 1;
  refreshSourceSnapshot?: (reason?: string) => Promise<void>;
  getSourceSnapshotFingerprint?: (options?: SourceSnapshotFingerprintOptions) =>
    | string
    | undefined
    | Promise<string | undefined>;
};

async function refreshAgentSourceSnapshot(
  fs: SourceContextFsWrapper,
  reason: string,
): Promise<boolean> {
  const ensureSourceSnapshotFresh = fs.ensureSourceSnapshotFresh;
  if (typeof ensureSourceSnapshotFresh === "function") {
    if (fs.sourceSnapshotFreshnessOptionsVersion === 1) {
      await IntrinsicReflectApply(ensureSourceSnapshotFresh, fs, [reason, { maxAgeMs: 0 }]);
      return true;
    }
    const refreshSourceSnapshot = fs.refreshSourceSnapshot;
    if (typeof refreshSourceSnapshot === "function") {
      await IntrinsicReflectApply(refreshSourceSnapshot, fs, [reason]);
      return true;
    }
    return false;
  }
  const refreshSourceSnapshot = fs.refreshSourceSnapshot;
  if (typeof refreshSourceSnapshot !== "function") return false;
  await IntrinsicReflectApply(refreshSourceSnapshot, fs, [reason]);
  return true;
}

function isPrototypeInstance(
  prototype: FSAdapterWrapper | MultiProjectFSAdapter,
  value: unknown,
): boolean {
  return typeof value === "object" && value !== null &&
    IntrinsicReflectApply(ObjectPrototypeIsPrototypeOf, prototype, [value]) as boolean;
}

function runWithCapturedSourceContext<T>(
  fsWrapper: SourceContextFsWrapper,
  projectSlug: string,
  token: string,
  fn: () => Promise<T>,
  projectId: string | undefined,
  options: ReturnType<typeof buildAgentSourceRunOptions>,
): Promise<T> {
  const args = [projectSlug, token, fn, projectId, options] as const;

  if (isPrototypeInstance(FSAdapterWrapperPrototype, fsWrapper)) {
    return IntrinsicReflectApply(
      FSAdapterWrapperRunWithContext,
      fsWrapper,
      args,
    ) as Promise<T>;
  }

  if (isPrototypeInstance(MultiProjectFSAdapterPrototype, fsWrapper)) {
    return IntrinsicReflectApply(
      MultiProjectFSAdapterRunWithContext,
      fsWrapper,
      args,
    ) as Promise<T>;
  }

  const isMultiProjectMode = fsWrapper.isMultiProjectMode;
  const runWithContext = fsWrapper.runWithContext;
  if (
    typeof isMultiProjectMode !== "function" ||
    IntrinsicReflectApply(isMultiProjectMode, fsWrapper, []) !== true ||
    typeof runWithContext !== "function"
  ) {
    throw INVALID_ARGUMENT.create({
      detail: "Alternate agent source requires a multi-project runtime context",
    });
  }
  return IntrinsicReflectApply(runWithContext, fsWrapper, args) as Promise<T>;
}

async function requireAgentSourceSnapshotFingerprint(
  ctx: HandlerContext,
  reason: string,
  options?: SourceSnapshotFingerprintOptions,
): Promise<string> {
  const fs = ctx.adapter.fs as SourceContextFsWrapper;
  const getSourceSnapshotFingerprint = fs.getSourceSnapshotFingerprint;
  if (
    typeof getSourceSnapshotFingerprint !== "function" ||
    !await refreshAgentSourceSnapshot(fs, reason)
  ) {
    throw SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
      detail: "The project filesystem cannot verify the branch source snapshot identity",
    });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const fingerprint = await IntrinsicReflectApply(getSourceSnapshotFingerprint, fs, [options]);
    if (fingerprint) return fingerprint;
  }
  throw SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
    detail: "The project filesystem did not provide a branch source snapshot identity",
  });
}

function getAgentSourceFingerprintOptions(
  config: VeryfrontConfig,
): SourceSnapshotFingerprintOptions {
  return {
    purpose: "agent-config",
    ...getAgentRuntimeMarkdownDiscoveryPaths(config),
  };
}

type GuardedAgentSourceConfig = {
  config: VeryfrontConfig;
  fingerprint: string;
  fingerprintOptions: SourceSnapshotFingerprintOptions;
};

async function resolveGuardedAgentSourceConfig(
  ctx: HandlerContext,
  sourceContext: RuntimeAgentSourceContext,
  environment: Record<string, string>,
): Promise<GuardedAgentSourceConfig> {
  // Hosted config evaluation reads only the three veryfront.config candidates;
  // project Markdown cannot affect it. Use the same conservative pre-config
  // scope on both sides, then establish the discovery-aware baseline after the
  // validated config reveals every custom root.
  const options: SourceSnapshotFingerprintOptions = { purpose: "agent-config" };
  const before = await requireAgentSourceSnapshotFingerprint(
    ctx,
    "agent-source-config-start",
    options,
  );
  const config = await resolveAgentSourceConfig(ctx, sourceContext, environment);
  const after = await requireAgentSourceSnapshotFingerprint(
    ctx,
    "agent-source-config-identity",
    options,
  );
  if (after !== before) {
    throw createSourceSnapshotChangedError(
      "The branch source changed while its agent configuration was evaluated",
    );
  }
  return { config, fingerprint: after, fingerprintOptions: options };
}

function assertAgentSourceMatchesHostedTarget(
  ctx: HandlerContext,
  payload: InternalAgentStreamRequest,
): void {
  const fsWrapper = ctx.adapter.fs as SourceContextFsWrapper;
  if (!fsWrapper.isMultiProjectMode?.()) return;
  if (payload.agentSource.type !== "branch") return;
  const sourceBranchId = sourceBranchIdOf(payload);
  if (sourceBranchId) {
    if (
      payload.agentSource.type !== "branch" ||
      !ctx.branchId ||
      !ctx.branchName ||
      sourceBranchId !== ctx.branchId ||
      payload.agentSource.branch !== ctx.branchName
    ) {
      throw PERMISSION_DENIED.create({
        detail: "Signed agent source does not match the trusted preview branch target",
      });
    }
    return;
  }

  if (
    !sourceBranchId &&
    (!ctx.defaultBranchName || payload.agentSource.branch !== ctx.defaultBranchName)
  ) {
    throw PERMISSION_DENIED.create({
      detail: "Signed agent source does not match the trusted default branch target",
    });
  }
}

function buildAgentSourceRunOptions(sourceContext: RuntimeAgentSourceContext): {
  productionMode: boolean;
  releaseId?: string | null;
  branch?: string | null;
  environmentName?: string | null;
} {
  switch (sourceContext.type) {
    case "branch":
      return {
        productionMode: false,
        branch: sourceContext.branch,
      };
    case "environment":
      return {
        productionMode: true,
        environmentName: sourceContext.environmentName,
        releaseId: sourceContext.releaseId,
      };
    case "release":
      return {
        productionMode: true,
        releaseId: sourceContext.releaseId,
      };
  }
}

function applyBuilderHeaders(target: Response, source: Headers): Response {
  const result = copyNativeResponse(target);
  const headers = readResponseValue<Headers>(result, ResponseHeadersGet);
  IntrinsicReflectApply(HeadersForEach, source, [
    (value: string, key: string) => {
      if (!IntrinsicReflectApply(HeadersHas, headers, [key])) {
        IntrinsicReflectApply(HeadersSet, headers, [key, value]);
      }
    },
  ]);
  return result;
}

function setResponseHeaders(
  target: Response,
  entries: readonly (readonly [string, string])[],
): Response {
  const result = copyNativeResponse(target);
  const headers = readResponseValue<Headers>(result, ResponseHeadersGet);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    IntrinsicReflectApply(HeadersSet, headers, [entry[0], entry[1]]);
  }
  return result;
}

function parseAgentStreamPayload(
  rawPayload: unknown,
  ingressCredentials: RuntimeAgentIngressCredentials,
): InternalAgentStreamRequest {
  // A header credential takes the place of its body field, so every later
  // reader of `payload.credentials` sees the resolved value.
  const invocation = parseRuntimeAgentRunInvocationValue(rawPayload, ingressCredentials);
  if (invocation.run.requestedByUserId === null) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  // The stream request carries the invocation fields, so it is read the same way.
  return parseInvocationOwnData(
    buildRuntimeAgentControlPlaneStreamRequestFromInvocation(invocation),
    (input) =>
      IntrinsicReflectApply(
        TrustedInternalAgentStreamRequestParse,
        TrustedInternalAgentStreamRequestSchema,
        [input],
      ) as InternalAgentStreamRequest,
  );
}

function getPathRunId(pathname: string): string | null {
  const match = RUN_STREAM_PATH_REGEX.exec(pathname) ?? RUN_EXECUTE_PATH_REGEX.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** getPathRunId decodes, which throws on a malformed escape; reporting must not. */
function safeRunId(req: Request): string | null {
  try {
    return getPathRunId(new URL(req.url).pathname);
  } catch {
    return null;
  }
}

function resolveIngressSourceCredentials(payload: InternalAgentStreamRequest, ctx: HandlerContext) {
  const apiAuthToken = payload.sourceProject
    ? payload.credentials?.authToken || ""
    : payload.credentials?.authToken || ctx.proxyToken || "";
  const sourceAuthToken = payload.sourceProject
    ? payload.credentials?.sourceAuthToken || ""
    : apiAuthToken;
  return { apiAuthToken, sourceAuthToken };
}

/**
 * A shared account agent executes in the consuming project, but its knowledge
 * is part of its pinned source release. Only the framework knowledge tool
 * reads it, with the source credential that can read nothing but that release.
 *
 * @internal Exported for tests.
 */
export function sharedAgentKnowledgeSource(
  payload: InternalAgentStreamRequest,
  sourceAuthToken: string,
): HostedKnowledgeSourceScope | undefined {
  const source = payload.agentSource;
  // The signed definition's own selection caps every source read; without it
  // nothing is bound and the tool keeps reading the consuming project.
  const knowledge = payload.agentConfig?.knowledge;
  if (!payload.sourceProject || !payload.agentEntrypoint || !sourceAuthToken) return undefined;
  if (source.type === "branch" || knowledge === undefined) return undefined;
  return {
    releaseId: source.releaseId,
    knowledge,
    listKnowledgeFiles: createSourceReleaseKnowledgeLister({
      projectId: payload.sourceProject.projectId,
      projectSlug: payload.sourceProject.projectSlug,
      releaseId: source.releaseId,
      authToken: sourceAuthToken,
      apiUrl: resolveHostOwnedSourceApiBaseUrl(),
    }),
  };
}

function buildIngressSourceContext(
  payload: InternalAgentStreamRequest,
  ctx: HandlerContext,
  apiAuthToken: string,
  sourceAuthToken: string,
) {
  const projectRuntimeToken = payload.sourceProject ? apiAuthToken : ctx.proxyToken || "";
  const requestScopedContext: HandlerContext = {
    ...ctx,
    proxyToken: sourceAuthToken || undefined,
    // The signed invocation is authoritative. Never promote an unrelated
    // request header into the environment used for hosted evaluation.
    environmentId: payload.agentSource.type === "branch"
      ? payload.executionEnvironmentId
      : sourceEnvironmentIdOf(payload) ?? undefined,
    requestContext: ctx.requestContext
      ? { ...ctx.requestContext, token: sourceAuthToken }
      : ctx.requestContext,
  };
  return { projectRuntimeToken, requestScopedContext };
}

function assertGuardedConfigFingerprint(actual: string, guarded: GuardedAgentSourceConfig): void {
  if (actual !== guarded.fingerprint) {
    throw createSourceSnapshotChangedError(
      "The branch source changed after its agent configuration was evaluated",
    );
  }
}

function resolveIngressPlatformDependencies(
  payload: InternalAgentStreamRequest,
  ctx: HandlerContext,
  verifiedClaims: Parameters<typeof getVerifiedPlatformToolDependencies>[0],
  rawBody: string,
) {
  const platformDependencyScope = {
    projectId: payload.executionProject?.projectId ?? ctx.projectId,
    runId: payload.runId,
    agentId: payload.agentId,
  };
  const platformDependencies = platformDependencyScope.projectId
    ? getVerifiedPlatformToolDependencies(verifiedClaims, {
      ...platformDependencyScope,
      projectId: platformDependencyScope.projectId,
    })
    : undefined;
  if (
    Object.hasOwn(
      IntrinsicReflectApply(JsonParse, JSON, [rawBody]),
      "platformToolDependencies",
    ) && platformDependencies === undefined
  ) {
    throw PERMISSION_DENIED.create({
      detail: "Operator-verified platform dependency authority is unavailable",
    });
  }
  return { platformDependencyScope, platformDependencies };
}

function assertNamedSourceCredential(
  payload: InternalAgentStreamRequest,
  apiAuthToken: string,
): void {
  if (payload.agentSource.type === "environment" && !apiAuthToken) {
    throw AUTHENTICATION_REQUIRED.create({
      detail: "Named agent source environment requires a request-scoped API token",
    });
  }
}

export class AgentStreamHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "AgentStreamHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: RUN_STREAM_PATH_REGEX, method: "POST" },
      { pattern: RUN_EXECUTE_PATH_REGEX, method: "POST" },
    ],
  };

  readonly #cancelRun: (runId: string) => void;

  constructor(private readonly deps: AgentStreamHandlerDeps = defaultDeps) {
    super();
    this.#cancelRun = deps.sessionManager === agentRunSessionManager
      ? cancelSharedManagerRun
      : captureRunCanceller(deps.sessionManager);
  }

  private withAgentSourceContext<T>(
    ctx: HandlerContext,
    sourceContext: RuntimeAgentSourceContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    const fsWrapper = ctx.adapter.fs as SourceContextFsWrapper;
    if (!ctx.projectSlug) {
      throw INVALID_ARGUMENT.create({
        detail: "Alternate agent source requires a multi-project runtime context",
      });
    }

    const token = ctx.proxyToken || "";
    return runWithCapturedSourceContext(
      fsWrapper,
      ctx.projectSlug,
      token,
      fn,
      ctx.projectId,
      buildAgentSourceRunOptions(sourceContext),
    );
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }
    const streamedPIIInheritanceSupported = IntrinsicReflectApply(HeadersGet, req.headers, [
      "X-Veryfront-Streamed-PII-Inheritance",
    ]) === "1";

    // Lame-duck: reject NEW agent streams during graceful shutdown before any
    // control-plane verification, discovery, or runtime-owner resolution, so the
    // API gets a clean pre-side-effect failure (without the runtime-owner header
    // that would otherwise re-pin the run to this terminating pod) and can retry
    // against another instance. In-flight streams are unaffected.
    if (isServerShuttingDown()) {
      return this.respond(buildRuntimeShuttingDownResponse(this.createResponseBuilder(ctx)));
    }

    let verifiedRun = false;
    let pendingRecovery: { runId: string; session: ManagedRecoveryRunSession } | undefined;
    // Platform MCP sources created for this run negotiate sessions that must be
    // released when its response ends, or here if no response takes them over.
    const platformSources = createRemoteToolSourceOwner();
    let platformSourcesReleaseDeferred = false;
    // Work the deadline cut off keeps its sources until it settles.
    let racedWorkPending = false;
    let deadlineGuard: DeadlineGuard | undefined;
    const releasePlatformSources = () => {
      platformSources.dispose().catch((cleanupError: unknown) => {
        logger.warn("Platform MCP session cleanup failed", {
          errorName: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
        });
      });
    };
    const builder = this.createResponseBuilder(ctx)
      .withCORS(req, ctx.securityConfig?.cors)
      .withSecurity(ctx.securityConfig ?? undefined, req);

    try {
      const pathRunId = getPathRunId(new URL(req.url).pathname);
      const ingressCredentials = readInvocationIngressCredentials(req);
      const detached = RUN_EXECUTE_PATH_REGEX.test(new URL(req.url).pathname);
      if (detached && getControlPlaneExecuteIngressKind(req) === "project") return this.continue();
      const ingress = detached && pathRunId
        ? consumeControlPlaneExecuteIngress(req, ctx, pathRunId)
        : undefined;
      const rawBody = ingress?.rawBody ?? await readInternalAgentRequestBody(
        detached ? req.clone() : req,
        INTERNAL_AGENT_STREAM_MAX_BODY_BYTES,
      );
      const rawPayload: unknown = JsonParse(rawBody);
      if (
        detached && typeof rawPayload === "object" && rawPayload !== null &&
        Object.hasOwn(rawPayload, "kind")
      ) return this.continue();
      const payload = parseAgentStreamPayload(
        IntrinsicReflectApply(JsonParse, JSON, [rawBody]),
        ingressCredentials,
      );
      if (!pathRunId || pathRunId !== payload.runId) {
        return this.respond(builder.json({ error: "CONTROL_PLANE_RUN_ID_MISMATCH" }, 400));
      }
      const verifiedClaims = ingress?.claims ?? await verifyControlPlaneRequest(req, ctx, rawBody, {
        expectedSubject: payload.runId,
        expectedSurface: "studio",
      });
      // Setup can fail before the stream opens its agent.run span.
      verifiedRun = true;
      setActiveSpanAttributes({
        "agent.id": payload.agentId,
        "run.id": payload.runId,
        "project.id": verifiedClaims.project_id,
      });
      bindManagedRecoveryCredentials(verifiedClaims, {
        authToken: payload.credentials?.authToken,
        sourceAuthToken: payload.credentials?.sourceAuthToken,
        terminalToken: readIngressCredential(req, INGRESS_RUN_TERMINAL_TOKEN_HEADER),
        writerToken: readIngressCredential(req, INGRESS_RUN_EVENT_TOKEN_HEADER),
      });
      const nativeRecovery = await prepareBootNativeRecoveryAdmission(verifiedClaims);
      const detachedExecution = detached
        ? await parseDetachedExecution({
          rawBody,
          runId: payload.runId,
          projectId: ctx.projectId ?? "",
          claims: verifiedClaims,
        })
        : undefined;
      if (detached && (payload.sourceProject || payload.managedRecoveryAdmission)) {
        throw new ControlPlaneRequestError(
          400,
          "Detached execution requires a normal project agent",
        );
      }
      assertManagedRecoveryExecutionBinding(payload, verifiedClaims);
      // Capture host process identity before entering project-controlled environment scopes.
      const runtimeIdentity = getServiceRuntimeIdentity();
      const runtimeNameHeader = EncodeURIComponent(runtimeIdentity.name);
      const { platformDependencyScope, platformDependencies } = resolveIngressPlatformDependencies(
        payload,
        ctx,
        verifiedClaims,
        rawBody,
      );
      const runEventAppendToken = readIngressCredential(req, INGRESS_RUN_EVENT_TOKEN_HEADER);
      const terminalToken = readRunTerminalToken(req);
      const pauseToken = readIngressCredential(req, INGRESS_RUN_STOP_TOKEN_HEADER);
      assertSharedAgentSourceProject(ctx, payload);
      assertAgentSourceMatchesHostedTarget(ctx, payload);
      const { apiAuthToken, sourceAuthToken } = resolveIngressSourceCredentials(payload, ctx);
      const executionProject = payload.executionProject;
      const terminalProjectId = executionProject?.projectId ?? ctx.projectId;
      const currentRunId = await verifiedCanonicalRunId({
        token: terminalToken,
        projectId: terminalProjectId,
        publicRunId: payload.runId,
        verify: this.deps.verifyRunTerminalToken,
      });
      const nativeAuthority = detachedExecution
        ? (() => {
          const authToken = payload.credentials?.authToken;
          const projectId = ctx.projectId;
          if (!currentRunId || !projectId || !runEventAppendToken || !terminalToken || !authToken) {
            throw new ControlPlaneRequestError(401, "Detached execution authority is unavailable");
          }
          return { canonicalRunId: currentRunId, projectId, terminalToken, authToken };
        })()
        : undefined;
      let projectEventPersistence: ProjectEventPersistence | undefined;
      if (detachedExecution && currentRunId) {
        projectEventPersistence = {
          mode: "runtime-owned-v1" as const,
          canonicalRunId: currentRunId,
          latestEventId: 0,
          latestExternalEventSequence: 0,
        };
      } else if (platformDependencies !== undefined) {
        projectEventPersistence = getProjectEventPersistenceSchema().optional().parse(
          IntrinsicReflectApply(JsonParse, JSON, [rawBody]).projectEventPersistence,
        );
      }
      const writerProjectId = executionProject?.projectId ?? ctx.projectId;
      const leaseOnly = !!(projectEventPersistence && runEventAppendToken && writerProjectId) &&
        await isOperatorLeaseOnlyWriter({
          token: runEventAppendToken,
          projectId: writerProjectId,
          runId: payload.runId,
        });
      const createEventWriter = (
        cursor: { latestEventId: number; latestExternalEventSequence: number },
      ) => {
        if (!projectEventPersistence || payload.managedRecoveryAdmission || !runEventAppendToken) {
          throw new Error("Invalid project event writer admission");
        }
        if (!writerProjectId) throw new Error("Project writer requires an exact project");
        return createProjectEventWriter({
          apiUrl: resolveVeryfrontApiBaseUrlFromHostEnv(),
          runId: payload.runId,
          canonicalRunId: projectEventPersistence.canonicalRunId,
          projectId: writerProjectId,
          leaseOnly,
          threadId: payload.threadId,
          token: runEventAppendToken,
          latestEventId: cursor.latestEventId,
          latestExternalEventSequence: cursor.latestExternalEventSequence,
        });
      };
      const projectEventWriter = projectEventPersistence && !detachedExecution
        ? createEventWriter(projectEventPersistence)
        : undefined;
      assertNamedSourceCredential(payload, apiAuthToken);
      // Exact retries still need verified ingress and terminal authority. Return
      // the original acceptance before repeating admission or loading source.
      if (detachedExecution) {
        const accepted = await readAcceptedDetachedExecution(detachedExecution);
        if (accepted) return this.respond(applyBuilderHeaders(accepted, builder.headers));
      }
      // Protocol version 2: consume the single-use dispatch admission while the
      // event cursor still equals the API's acknowledged position, before any
      // discovery, tool or model call.
      // A same-project publication carries only its exact entrypoint. Managed
      // recovery is admitted by its own recovery claim, not this one.
      // Branch runs that select an exact entrypoint are not publications.
      // The protocol is decided for the project this dispatch was authenticated
      // for, the one the capabilities report answered: a shared agent's source,
      // not the consuming project that executes the run.
      const isPublicationDispatch = payload.sourceProject !== undefined ||
        (payload.agentEntrypoint !== undefined && payload.agentSource.type !== "branch");
      const cancelStartedRun = this.#cancelRun;
      let admittedDispatch: AdmittedDispatch | undefined;
      if (
        isPublicationDispatch && !payload.managedRecoveryAdmission &&
        servesAccountAgentProtocolV2(ctx, ctx.projectId)
      ) {
        admittedDispatch = requireAdmittedDispatch(
          await claimAccountAgentDispatchAdmission({
            // The run's credentials go only to the host-owned API, never to an
            // address a project environment file supplied.
            apiUrl: resolveHostOwnedSourceApiBaseUrl(),
            authToken: payload.credentials?.authToken ?? "",
            terminalToken,
            projectId: terminalProjectId,
            runId: payload.runId,
            sourceIsBranch: payload.agentSource.type === "branch",
            crossProjectWithoutInference: payload.sourceProject !== undefined &&
              !sameProjectId(terminalProjectId, payload.sourceProject.projectId) &&
              !payload.credentials?.inferenceAuthToken,
            crossProjectWithoutSource: payload.sourceProject !== undefined &&
              !sameProjectId(terminalProjectId, payload.sourceProject.projectId) &&
              !sourceAuthToken,
            persistence: projectEventPersistence,
            deadlineAt: payload.effectiveDeadlineAt,
            signal: req.signal,
            claim: ownFunction<ClaimRunAdmission>(this.deps, "claimRunAdmission"),
          }),
        );
        // From admission on, the signed deadline cancels the run and aborts
        // preparation, even while config or discovery never settles.
        // The control-plane request ending stops preparation the same way.
        deadlineGuard = admittedDispatch.armDeadline(
          () => cancelStartedRun(payload.runId),
          req.signal,
        );
      }
      const preparationSignal = deadlineGuard
        ? joinPrivateAbortSignals(req.signal, deadlineGuard.signal)
        : req.signal;
      // A module already evaluating cannot be interrupted. Every later import,
      // registry commit and execution step asserts the guard, and the abandoned
      // work keeps its resources until it settles.
      const discardResponse = (response: Response) => {
        try {
          cancelBody(response);
        } catch (error) {
          logger.warn("Unused agent stream response could not be cancelled", {
            runId: payload.runId,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
      };
      const raceDeadline = (work: Promise<HandlerResult>): Promise<HandlerResult> => {
        if (!deadlineGuard) return work;
        racedWorkPending = true;
        return deadlineGuard.race(work, (result, dropped) => {
          racedWorkPending = false;
          if (!dropped) return;
          if (result?.response) discardResponse(result.response);
          releasePlatformSources();
        });
      };
      // Shared execution receives the control plane's run-bound invocation
      // credential for the consuming project. The source credential only reads
      // its pinned release: agent source, and the framework knowledge tool's
      // reads of that release. Project tools and inference never receive it.
      // Legacy requests keep their user credential within framework API calls.
      // The process host token is never combined with request-selected tenant
      // identity, so it is not a fallback here either. The platform MCP tool
      // source is framework-owned: it authenticates with the verified run
      // invocation credential, whose scope profile authorizes the platform
      // tool callbacks (files:write among them) that the stream credential
      // deliberately lacks.
      const ingressSourceContext = buildIngressSourceContext(
        payload,
        ctx,
        apiAuthToken,
        sourceAuthToken,
      );
      // A detached installed host has no browser proxy credential. Its original
      // signed invocation and terminal binding already establish this run's
      // project credential; preserve that identity in authored tool context.
      const projectRuntimeToken = nativeAuthority?.authToken ??
        ingressSourceContext.projectRuntimeToken;
      const requestScopedContext = ingressSourceContext.requestScopedContext;
      logger.info("Accepted internal agent stream request", {
        runId: payload.runId,
        threadId: payload.threadId,
        agentId: payload.agentId,
        projectId: requestScopedContext.projectId,
        projectSlug: requestScopedContext.projectSlug,
        messageCount: payload.messages.length,
        toolCount: payload.tools.length,
        agentSourceType: payload.agentSource.type,
        hasAgentConfig: Boolean(payload.agentConfig),
      });

      // Reserve cancellation ownership before source preparation can await tenant data.
      const reservedRecovery = verifiedClaims &&
          getVerifiedControlPlaneRecoveryAdmission(verifiedClaims)
        ? await this.deps.sessionManager.startManagedRecoveryRun({
          runId: payload.runId,
          threadId: payload.threadId,
          servingIdentity: ctx.projectId
            ? {
              projectId: ctx.projectId,
              spanAttributes: buildServingSpanAttributes(ctx),
            }
            : undefined,
          claims: verifiedClaims,
        })
        : undefined;
      if (reservedRecovery) {
        pendingRecovery = { runId: payload.runId, session: reservedRecovery };
      }
      const assertRecoveryActive = async () => {
        // An admitted publication must still be inside its signed deadline
        // at every startup step until execution begins.
        admittedDispatch?.assertBeforeDeadline();
        deadlineGuard?.assertActive();
        reservedRecovery?.signal.throwIfAborted();
        await reservedRecovery?.lifetime.assertCurrent();
        reservedRecovery?.signal.throwIfAborted();
      };
      await assertRecoveryActive();
      const nativeSourceSeal = verifiedClaims && detachedExecution
        ? getVerifiedNativeExecutionSource(verifiedClaims)
        : undefined;
      const snapshotRead = nativeSourceSeal && verifiedClaims && nativeAuthority
        ? createNativeExecutionSourceReader(resolveVeryfrontApiBaseUrlFromHostEnv())({
          claims: verifiedClaims,
          authToken: nativeAuthority.authToken,
          terminalToken: nativeAuthority.terminalToken,
          assertCurrent: assertRecoveryActive,
        })
        : undefined;
      const nativeSnapshot = snapshotRead &&
        await (deadlineGuard?.race(snapshotRead) ?? snapshotRead);
      const nativeSourceNamespace = nativeSnapshot && detachedExecution
        ? `native-source:${nativeSnapshot.source.projectId}:${nativeSnapshot.source.executionSnapshotId}:${nativeSnapshot.source.manifestHash}:${detachedExecution.receipt.dispatchAttemptId}`
        : undefined;
      // This adapter is execution-source-only. Runtime tool targets below continue
      // to derive from the original signed payload, never from this read-only FS.
      const executionSourceContext: HandlerContext = nativeSnapshot
        ? {
          ...requestScopedContext,
          adapter: {
            ...requestScopedContext.adapter,
            fs: createNativeSnapshotFileSystem(nativeSnapshot, requestScopedContext.projectDir),
          },
        }
        : requestScopedContext;
      const runWithoutSourceCredential = <T>(context: HandlerContext, fn: () => Promise<T>) =>
        withoutVerifiedCacheApiCredential(() => inSourceContext(context, fn))();
      const inSourceContext = <T>(context: HandlerContext, fn: () => Promise<T>) =>
        nativeSnapshot ? fn() : this.withAgentSourceContext(context, payload.agentSource, fn);

      if (reservedRecovery) await assertManagedRecoveryRequestBinding(payload, reservedRecovery);
      await assertRecoveryActive();

      const bindDiscoveredRuntimeInput = (
        runtimeInput: ReturnType<typeof sanitizeRuntimeRunAgentInput>,
        runtimeBaseAgent: ReturnType<typeof resolveRuntimeBaseAgent>,
        projectScopedContext: HandlerContext,
        configSourceObservation: CachedSourceObservation | undefined,
        discoverySourceObservation: CachedSourceObservation | undefined,
      ) => {
        // Preview qualification requires a concrete branch UUID. Main-branch runs
        // execute normally without private proof and cannot qualify this protocol.
        if (
          configSourceObservation && discoverySourceObservation && currentRunId &&
          projectScopedContext.projectId &&
          projectScopedContext.branchId && payload.agentSource.type === "branch" &&
          !payload.sourceProject &&
          !payload.managedRecoveryAdmission
        ) {
          bindSourceObservationStages(runtimeInput, {
            identity: {
              projectId: projectScopedContext.projectId,
              branchId: projectScopedContext.branchId,
              canonicalRunId: currentRunId,
              publicRunId: payload.runId,
              agentId: runtimeBaseAgent.id,
            },
            config: configSourceObservation,
            discovery: discoverySourceObservation,
          });
        }
        bindManagedRecoveryInput(runtimeInput, verifiedClaims);
        if (projectEventWriter) bindProjectEventWriter(runtimeInput, projectEventWriter);
        if (reservedRecovery) {
          bindManagedRecoveryRunSession(runtimeInput, reservedRecovery, () => {
            pendingRecovery = undefined;
          });
        }
        if (platformDependencies && platformDependencyScope.projectId) {
          registerPlatformDependencyOwner(runtimeInput, verifiedClaims, {
            ...platformDependencyScope,
            projectId: platformDependencyScope.projectId,
          });
        }
      };

      let detachedInvocationCleanup = () => {};
      const createDiscoveredAgentExecution = (
        projectScopedContext: HandlerContext,
        envVarsForAgent: Record<string, string>,
        requestSourceFingerprint: string | undefined,
        sourceFingerprintOptions: SourceSnapshotFingerprintOptions,
        configSourceObservation: CachedSourceObservation | undefined,
      ) =>
      async () => {
        await assertRecoveryActive();
        const discovery = payload.agentEntrypoint
          ? await this.deps.ensureProjectDiscovery(projectScopedContext, assertRecoveryActive, {
            agentEntrypoint: payload.agentEntrypoint,
          })
          : await this.deps.ensureProjectDiscovery(projectScopedContext, assertRecoveryActive);
        if (
          payload.agentEntrypoint &&
          (discovery.agentEntrypointErrors ?? discovery.errors).length > 0
        ) {
          throw INITIALIZATION_ERROR.create({
            detail: "The selected agent source could not be loaded",
          });
        }
        await assertRecoveryActive();
        if (requestSourceFingerprint !== undefined) {
          const discoverySourceFingerprint = await requireAgentSourceSnapshotFingerprint(
            projectScopedContext,
            "agent-source-discovery-identity",
            sourceFingerprintOptions,
          );
          assertDiscoveredSourceFingerprint(requestSourceFingerprint, discoverySourceFingerprint);
        }

        await assertRecoveryActive();
        const agent = payload.agentEntrypoint
          ? discovery.agents.get(payload.agentId)
          : this.deps.getAgent(payload.agentId);
        if (!agent) {
          logger.warn("Internal agent stream request referenced unknown agent", {
            runId: payload.runId,
            agentId: payload.agentId,
            projectId: projectScopedContext.projectId,
            projectSlug: projectScopedContext.projectSlug,
          });
          setActiveSpanErrorStatus(new Error("Agent not found"));
          return this.respond(builder.json({ error: "Agent not found" }, 404));
        }

        // veryfront-api is the trusted control-plane caller; it resolves
        // authorization before attaching request-scoped project-agent config.
        const discoverySourceObservation = configSourceObservation &&
            projectScopedContext.projectId && projectScopedContext.branchId
          ? await observeCachedSource(projectScopedContext.adapter.fs)
          : undefined;
        const runtimeBaseAgent = resolveRuntimeBaseAgent(payload, agent);
        if (isAgentIsolationEnabled()) assertWorkerAgentSupported(runtimeBaseAgent as Agent);
        const runtimeInput = sanitizeRuntimeRunAgentInput(
          toRuntimeRunAgentInput(payload),
          runtimeBaseAgent as Agent,
        );
        bindDiscoveredRuntimeInput(
          runtimeInput,
          runtimeBaseAgent,
          projectScopedContext,
          configSourceObservation,
          discoverySourceObservation,
        );
        const providerReplayCheckpoints = getServerResolvedProviderReplayCheckpoints({
          forwardedProps: runtimeInput.forwardedProps,
          ...(runtimeInput.serverResolvedProviderReplayCheckpoints !== undefined
            ? {
              serverResolvedProviderReplayCheckpoints:
                runtimeInput.serverResolvedProviderReplayCheckpoints,
            }
            : {}),
          serverEnvelopeVerified: true,
        });
        const veryfrontApiUrl = resolveVeryfrontApiBaseUrlFromHostEnv();
        const persistProviderReplayCheckpoint = this.deps
          .createRunScopedProviderReplayCheckpointPersister?.({
            apiUrl: veryfrontApiUrl,
            // The append route takes only the canonical run UUID, not the public id.
            runId: projectEventPersistence?.canonicalRunId ?? currentRunId ?? runtimeInput.runId,
            runEventAppendToken,
          });
        const localTools = this.deps.getLocalTools?.(runtimeBaseAgent.id);
        const platformRuntimeAgent = await withVeryfrontPlatformRemoteTools({
          currentRunId: projectEventPersistence?.canonicalRunId ?? currentRunId,
          agent: withForwardedInlineMcpServersPolicy(
            runtimeBaseAgent as Agent,
            payload.forwardedProps,
          ),
          token: apiAuthToken || null,
          projectId: executionProject?.projectId ??
            projectScopedContext.projectId ?? null,
          availableToolNames: runtimeInput.tools.map((tool) => tool.name),
          programmaticPlatformToolNames: platformDependencies?.flatMap(
            (entry) => [...entry.platformTools],
          ),
          programmaticPlatformRunId: runtimeInput.runId,
          captureProgrammaticPlatformSource: platformDependencies
            ? (source) => capturePlatformDependencySource(runtimeInput, source)
            : undefined,
          // The API binds the terminal token to the signed run-bound credential,
          // never to the host proxy token this source would otherwise fall back to.
          fileWriterToken: payload.credentials?.authToken ? runEventAppendToken : null,
          // The signed request's subject is this run; the writer follows it.
          fileWriterRunId: payload.runId,
          terminalAuthority: terminalToken && payload.credentials?.authToken
            ? { token: terminalToken, runId: payload.runId }
            : null,
          ownRemoteToolSource: (source) => platformSources.own(source),
        });
        await assertRecoveryActive();
        const runtimeAgent = await withExplicitVeryfrontStudioRemoteTools({
          currentRunId: projectEventPersistence?.canonicalRunId ?? currentRunId,
          agent: platformRuntimeAgent,
          token: projectRuntimeToken || null,
          projectId: executionProject?.projectId ??
            projectScopedContext.projectId ?? null,
          forwardedProps: runtimeInput.forwardedProps,
          availableToolNames: runtimeInput.tools.map((tool) => tool.name),
          conversationId: runtimeInput.threadId,
          ownRemoteToolSource: (source) => platformSources.own(source),
        });
        // The remote-tool wrappers clone the agent; keep its
        // markdown definition so fail-closed selectors survive.
        inheritRuntimeAgentMarkdownDefinition(
          runtimeBaseAgent as Agent,
          runtimeAgent,
        );

        // Source-defined MCP tool headers resolve these via
        // _getProjectEnv(); they are the same variables the source
        // config was evaluated against.
        logger.debug("Agent stream env vars loaded", {
          runId: payload.runId,
          projectSlug: projectScopedContext.projectSlug,
          count: Object.keys(envVarsForAgent).length,
        });

        // verifyControlPlaneRequest above authenticates the raw envelope before
        // this verified credential can be bound to the runtime input.
        registerAgentStreamRuntimeCredentials(runtimeInput, payload, verifiedClaims, pauseToken);
        const sandboxProjectId = executionProject?.projectId ??
          projectScopedContext.projectId ?? null;
        const runIdBindsToolAuthorization = bindsAuthoredToolRun({
          currentRunId,
          terminalProjectId,
          sandboxProjectId,
        });
        registerAgentStreamChildRunAuthority(runtimeInput, {
          verifiedClaims,
          parentRunId: runIdBindsToolAuthorization ? currentRunId : undefined,
          projectId: sandboxProjectId,
          authToken: payload.credentials?.authToken,
          terminalToken,
        });
        const runAgentStream = () =>
          createRuntimeAgentStreamResponse(runtimeInput, runtimeAgent, {
            ...this.deps,
            streamedPIIInheritanceSupported,
            runIdBindsToolAuthorization,
            verifiedRunId: runIdBindsToolAuthorization ? currentRunId : undefined,
            ...(currentRunId ? { canonicalRunId: currentRunId } : {}),
            localTools,
            providerReplayCheckpoints,
            persistProviderReplayCheckpoint,
            servingIdentity: ctx.projectId
              ? {
                projectId: ctx.projectId,
                spanAttributes: buildServingSpanAttributes(ctx),
              }
              : undefined,
            projectAgentSandbox: {
              apiUrl: veryfrontApiUrl,
              authToken: projectRuntimeToken || undefined,
              branchId: executionProject
                ? executionProject.runtimeTargetBranchId
                : payload.runtimeTargetBranchId,
              projectId: sandboxProjectId,
            },
          });
        const shouldIsolateEnv = apiAuthToken.length > 0;
        const agentEnv = buildAgentStreamEnv({
          envVars: envVarsForAgent,
          projectSlug: executionProject?.projectSlug ??
            projectScopedContext.projectSlug,
        });
        const trustedIdentity = resolveTrustedAgentStreamIdentity(
          executionProject,
          projectScopedContext,
        );
        const executeStream = async () => {
          if (!shouldIsolateEnv) return await runAgentStream();
          if (trustedIdentity) {
            return await runWithTrustedProjectEnv(
              agentEnv,
              trustedIdentity,
              runAgentStream,
            );
          }
          return await runWithProjectEnv(agentEnv, runAgentStream);
        };
        await assertRecoveryActive();
        const executeWithKnowledge = () =>
          runtimeBaseAgent.config.knowledge !== undefined
            ? runWithVerifiedHostedKnowledge(
              verifiedClaims,
              executeStream,
              runtimeBaseAgent.config.knowledge,
            )
            : executeStream();
        const startStream = () =>
          runWithVerifiedIntegrationHelper(verifiedClaims, executeWithKnowledge);
        if (detachedExecution && nativeAuthority) {
          const response = await startDetachedProjectAgent({
            execution: detachedExecution,
            runtimeInput,
            apiUrl: veryfrontApiUrl,
            ...nativeAuthority,
            createResponse: async (cursor) => {
              if (!nativeRecovery) bindProjectEventWriter(runtimeInput, createEventWriter(cursor));
              const started = await startStream();
              deadlineGuard?.repeatCancellation();
              return started;
            },
            cleanup: async () => {
              deadlineGuard?.stop();
              detachedInvocationCleanup();
              await platformSources.dispose();
            },
          });
          deadlineGuard?.detachRequest();
          platformSourcesReleaseDeferred = true;
          return this.respond(applyBuilderHeaders(response, builder.headers));
        }
        const started = await startStream();
        let response = started;
        try {
          // A deadline cancellation that landed before the run was registered
          // is repeated once the run exists; the guard then lives with the body.
          deadlineGuard?.repeatCancellation();
          response = withResponseCleanup(started, releasePlatformSources, req.signal);
          if (deadlineGuard) {
            const guard = deadlineGuard;
            response = withResponseCleanup(response, () => guard.stop(), req.signal);
          }
          if (isSuccessfulAgentEventStream(response)) {
            response = setResponseHeaders(response, [
              [RUNTIME_ID_HEADER, runtimeIdentity.id],
              [RUNTIME_NAME_HEADER, runtimeNameHeader],
              [RUNTIME_MODE_HEADER, runtimeIdentity.mode],
            ]);
          }
          logger.info("Internal agent stream response created", {
            runId: payload.runId,
            threadId: payload.threadId,
            agentId: payload.agentId,
            projectId: projectScopedContext.projectId,
            projectSlug: projectScopedContext.projectSlug,
          });
          const runtimeOwnerInvokeUrl = await this.deps.resolveRuntimeOwnerInvokeUrl?.(req) ??
            null;
          const responseWithOwner = runtimeOwnerInvokeUrl
            ? setResponseHeaders(response, [[
              RUNTIME_OWNER_INVOKE_URL_HEADER,
              runtimeOwnerInvokeUrl,
            ]])
            : response;
          // The response body now owns the release and the deadline guard.
          platformSourcesReleaseDeferred = true;
          return this.respond(
            applyBuilderHeaders(responseWithOwner, builder.headers),
          );
        } catch (error) {
          // No caller receives this run's response, so stop what was started.
          if (isSuccessfulAgentEventStream(started)) cancelStartedRun(payload.runId);
          discardResponse(response);
          throw error;
        }
      };

      let sharedRegistryScope: string | null = null;
      const runWithAgentSourceContext = () =>
        inSourceContext(
          executionSourceContext,
          () =>
            runWithVerifiedCacheApiCredential(verifiedClaims, async () => {
              await assertRecoveryActive();
              if (nativeSnapshot || payload.sourceProject || payload.agentEntrypoint) {
                sharedRegistryScope = tryGetRegistryScopeId();
              }
              // Resolved before the config load because hosted evaluation binds
              // config to the same environment the run will execute with.
              const envVarsForAgent = payload.sourceProject ? {} : await (
                this.deps.loadAgentSourceEnvironment ?? resolveAgentSourceEnvironment
              )(
                requestScopedContext,
                payload.agentSource,
                {
                  runtimeTargetKind: payload.runtimeTargetKind,
                  runtimeTargetEnvironmentId: payload.runtimeTargetEnvironmentId,
                  runtimeTargetBranchId: payload.runtimeTargetBranchId,
                  executionEnvironmentId: payload.executionEnvironmentId,
                  ...(payload.sourceTargetEnvironmentId !== undefined
                    ? { sourceTargetEnvironmentId: payload.sourceTargetEnvironmentId }
                    : {}),
                  ...(payload.sourceTargetBranchId !== undefined
                    ? { sourceTargetBranchId: payload.sourceTargetBranchId }
                    : {}),
                },
                sourceAuthToken,
                preparationSignal,
              );
              await assertRecoveryActive();
              const guardedSourceConfig = !nativeSnapshot && payload.agentSource.type === "branch"
                ? await resolveGuardedAgentSourceConfig(
                  requestScopedContext,
                  payload.agentSource,
                  envVarsForAgent,
                )
                : undefined;
              await assertRecoveryActive();
              const nativeConfigFile = nativeSnapshot
                ? findNativeConfigFile(nativeSnapshot.paths)
                : undefined;
              const sourceConfig = nativeSnapshot && nativeSourceNamespace
                ? await evaluateHostedConfigSource({
                  cacheKey: nativeSourceNamespace,
                  source: nativeConfigFile
                    ? { fileName: nativeConfigFile, source: nativeSnapshot.read(nativeConfigFile) }
                    : null,
                  environmentName: buildAgentSourceEnvironmentName(payload.agentSource),
                  environment: envVarsForAgent,
                  signal: req.signal,
                })
                : guardedSourceConfig?.config ?? await resolveAgentSourceConfig(
                  requestScopedContext,
                  payload.agentSource,
                  envVarsForAgent,
                  assertRecoveryActive,
                );
              await assertRecoveryActive();
              const configSourceObservation =
                !nativeSnapshot && payload.agentSource.type === "branch" &&
                  !payload.sourceProject &&
                  !payload.managedRecoveryAdmission && currentRunId &&
                  requestScopedContext.projectId && requestScopedContext.branchId
                  ? await observeCachedSource(requestScopedContext.adapter.fs)
                  : undefined;
              const sourceFingerprintOptions = getAgentSourceFingerprintOptions(sourceConfig);
              const requestSourceFingerprint =
                !nativeSnapshot && payload.agentSource.type === "branch"
                  ? await requireAgentSourceSnapshotFingerprint(
                    requestScopedContext,
                    "agent-source-runtime-start",
                    sourceFingerprintOptions,
                  )
                  : undefined;
              if (guardedSourceConfig !== undefined) {
                const currentConfigFingerprint = await requireAgentSourceSnapshotFingerprint(
                  requestScopedContext,
                  "agent-source-runtime-config-identity",
                  guardedSourceConfig.fingerprintOptions,
                );
                assertGuardedConfigFingerprint(currentConfigFingerprint, guardedSourceConfig);
              }
              const sourceScopedContext: HandlerContext = {
                ...executionSourceContext,
                config: sourceConfig,
              };
              // Source selection and config loading are framework-owned and may
              // use the signed user credential. Re-enter the same source with the
              // runtime credential before discovery or any project-authored agent
              // code can execute.
              const projectScopedContext: HandlerContext = {
                ...sourceScopedContext,
                proxyToken: (payload.sourceProject ? sourceAuthToken : projectRuntimeToken) ||
                  undefined,
                requestContext: sourceScopedContext.requestContext
                  ? {
                    ...sourceScopedContext.requestContext,
                    token: payload.sourceProject ? sourceAuthToken : projectRuntimeToken,
                  }
                  : sourceScopedContext.requestContext,
              };
              const executeInAgentSourceContext = async () => {
                await assertRecoveryActive();
                if (nativeSnapshot || payload.sourceProject || payload.agentEntrypoint) {
                  sharedRegistryScope = tryGetRegistryScopeId();
                }
                const sourceIntegrationPolicy = (
                  this.deps.normalizeSourceIntegrationPolicy ?? normalizeSourceIntegrationPolicy
                )(sourceConfig.integrations);
                if (requestSourceFingerprint !== undefined) {
                  const runtimeSourceFingerprint = await requireAgentSourceSnapshotFingerprint(
                    projectScopedContext,
                    "agent-source-credential-handoff",
                    sourceFingerprintOptions,
                  );
                  if (runtimeSourceFingerprint !== requestSourceFingerprint) {
                    throw createSourceSnapshotChangedError(
                      "The branch source changed while credentials were isolated for agent execution",
                    );
                  }
                }

                return await runWithExactSourceIntegrationPolicy(
                  sourceIntegrationPolicy,
                  createDiscoveredAgentExecution(
                    projectScopedContext,
                    envVarsForAgent,
                    requestSourceFingerprint,
                    sourceFingerprintOptions,
                    configSourceObservation,
                  ),
                );
              };
              return await runWithoutSourceCredential(
                projectScopedContext,
                executeInAgentSourceContext,
              );
            }),
        );
      // Agent code uses the caches of the environment that the run was signed for.
      // On a server for one project it shares them with the project's pages.
      const target = executionProject ?? payload;
      const runInAgentCacheSpace = <T>(operation: () => T): T =>
        cacheSpaces.requiresProject() || payload.sourceProject
          ? cacheSpaces.run({
            ...resolveTrustedAgentStreamIdentity(executionProject, requestScopedContext),
            mode: target.runtimeTargetKind,
            branch: target.runtimeTargetBranchId,
            agentProjectId: payload.sourceProject?.projectId,
          }, operation)
          : operation();
      const runWithInvocationCleanup = async () => {
        const cleanup = () => {
          if (!sharedRegistryScope) return;
          const retired = sharedRegistryScope;
          sharedRegistryScope = null;
          clearProjectDiscoveryCacheForScope(retired);
          clearTranspileCacheForNamespace(retired);
          clearRegistryScope(retired);
        };
        if (detachedExecution) detachedInvocationCleanup = cleanup;
        try {
          const result = await runWithAgentSourceContext();
          if (detachedExecution && result.response?.status === 202) return result;
          if (!result.response) {
            cleanup();
            return result;
          }
          return { ...result, response: withResponseCleanup(result.response, cleanup, req.signal) };
        } catch (error) {
          cleanup();
          throw error;
        }
      };
      if (nativeSourceNamespace && nativeSnapshot) {
        // Explicit source cache identity is needed even when no mutable filesystem
        // context exists. This is a cache version, never a release or write target.
        return await raceDeadline(runInAgentCacheSpace(() =>
          runWithCacheKeyContext({
            projectId: nativeSnapshot.source.projectId,
            mode: "preview",
            versionId: nativeSourceNamespace,
          }, () => runWithRegistryScopeNamespace(nativeSourceNamespace, runWithInvocationCleanup))
        ));
      }
      if (!payload.sourceProject || !executionProject) {
        return await raceDeadline(
          runInAgentCacheSpace(() =>
            payload.agentEntrypoint
              ? runWithRegistryScopeNamespace(
                createInvocationNamespace(),
                runWithInvocationCleanup,
              )
              : runWithAgentSourceContext()
          ),
        );
      }
      // Evaluated modules may capture credentials or environment values. Never
      // reuse ordinary source-project closures or another invocation's closures.
      const runInExecutionProject = () =>
        runWithRuntimeRequestContext({
          projectId: executionProject.projectId,
          projectSlug: executionProject.projectSlug,
          token: projectRuntimeToken,
          productionMode: executionProject.runtimeTargetKind === "environment",
          branch: executionProject.runtimeTargetBranchName ?? null,
          environmentName: executionProject.runtimeTargetEnvironmentName ?? null,
        }, () => runWithProjectEnv({}, runWithInvocationCleanup));
      const knowledgeSource = sharedAgentKnowledgeSource(payload, sourceAuthToken);
      return await raceDeadline(runWithRegistryScopeNamespace(
        createInvocationNamespace(),
        () =>
          knowledgeSource
            ? runWithHostedKnowledgeSource(
              knowledgeSource,
              () => runInAgentCacheSpace(runInExecutionProject),
            )
            : runInAgentCacheSpace(runInExecutionProject),
      ));
    } catch (error_) {
      if (verifiedRun) setActiveSpanErrorStatus(new Error("Agent stream setup failed"));
      return this.respondToStreamFailure(error_, req, ctx, builder);
    } finally {
      if (!platformSourcesReleaseDeferred) {
        if (!racedWorkPending) releasePlatformSources();
        deadlineGuard?.stop();
      }
      if (pendingRecovery) {
        const { runId, session } = pendingRecovery;
        this.deps.sessionManager.cancelRun(runId, session.signal);
        this.deps.sessionManager.settleCancelledRun(runId, session.signal);
        session.settle();
      }
    }
  }

  private respondToStreamFailure(
    error_: unknown,
    req: Request,
    ctx: HandlerContext,
    builder: ResponseBuilder,
  ): HandlerResult {
    // The first negative-cache failure owns diagnostics. Replays retain the
    // original error for response construction but must not repeat reports.
    const { error, replayed } = unwrapReplayedProjectEnvironmentFailure(error_);
    const knownResponse = knownAgentStreamFailureResponse(error, builder);
    if (knownResponse) return this.respond(knownResponse);

    if (isVeryfrontError(error)) {
      const response = errorToResponse(error, new URL(req.url).pathname);
      // errorToResponse strips `detail` from 5xx bodies, so the log and the
      // reported event are the only places it survives.
      if (readResponseValue<number>(response, ResponseStatusGet) >= 500 && !replayed) {
        const cause = describeErrorCause(error.cause);
        // A branch edit landing mid-request is retried by the control plane
        // on the next generation; only other 5xx failures are errors here.
        const log = isSourceSnapshotChangedError(error) ? logger.warn : logger.error;
        log.call(logger, "Internal agent stream request failed", {
          projectId: ctx.projectId,
          projectSlug: ctx.projectSlug,
          status: readResponseValue<number>(response, ResponseStatusGet),
          slug: error.slug,
          category: error.category,
          detail: error.detail,
          error: error.message,
          cause,
        });
        reportHandlerFailure(error, {
          boundary: "agent.stream.request",
          method: req.method,
          status: readResponseValue<number>(response, ResponseStatusGet),
          runId: safeRunId(req),
          projectId: ctx.projectId,
          projectSlug: ctx.projectSlug,
          slug: error.slug,
          category: error.category,
          detail: error.detail,
          cause,
        });
      }
      return this.respond(applyBuilderHeaders(response, builder.headers));
    }

    if (!replayed) {
      this.logWarn("Internal agent stream request failed", {
        error: error instanceof Error ? error.message : String(error),
        projectId: ctx.projectId,
        projectSlug: ctx.projectSlug,
      });
      logger.error("Internal agent stream handler failed", {
        projectId: ctx.projectId,
        projectSlug: ctx.projectSlug,
        error: error instanceof Error ? error.message : String(error),
      });
      // Unexpected failures have no slug or detail, so the captured stack is
      // the only real diagnostic.
      reportHandlerFailure(error, {
        boundary: "agent.stream.handler",
        method: req.method,
        status: HTTP_INTERNAL_SERVER_ERROR,
        runId: safeRunId(req),
        projectId: ctx.projectId,
        projectSlug: ctx.projectSlug,
      });
    }
    return this.respond(builder.json({ error: "Internal agent stream failed" }, 500));
  }
}

function findNativeConfigFile(paths: readonly string[]) {
  return VERYFRONT_CONFIG_FILES.find((name) => paths.includes(name));
}
