import { captureHostedAgentRuntimeContext } from "#veryfront/agent/runtime/run-runtime-context.ts";
import { runWithWorkerProjectCredential } from "#veryfront/agent/hosted/worker-run-credential.ts";
import { resolveWorkerAgentSandbox } from "#veryfront/agent/hosted/worker-agent-sandbox.ts";
import { createRecoveryStreamBarrier } from "#veryfront/runtime/recovery-stream-barrier.ts";
import { decodeNativeText } from "./native-recovery-text.ts";
import { captureHostedKnowledgeRevocation } from "#veryfront/knowledge/verified-hosted-knowledge-context.ts";
import { getServerResolvedProjectToolNames } from "#veryfront/agent/runtime/server-resolved-project-tools.ts";
import { readRunStepCounts } from "#veryfront/agent/runtime/run-step-budget.ts";
import {
  runProjectAgentCode,
  runWithConsoleRun,
} from "#veryfront/agent/runtime/project-console.ts";
import {
  assertDetachedExecutionCurrent,
  bindDetachedExecutionCancellation,
  bindDetachedExecutionPause,
  observeDetachedExecutionEvent,
  restoreDetachedExecutionText,
} from "./detached-execution.ts";
import {
  prepareSourceObservationFrames,
  SOURCE_SNAPSHOT_SSE_EVENT_NAME,
} from "./source-observation.ts";
import { getProjectEventWriter } from "./project-event-writer.ts";
import {
  readForwardedEvalEnvironmentContext,
  runWithEvalEnvironmentContext,
} from "#veryfront/agent/runtime/eval-environment-context-scope.ts";
import {
  chainPrivatePromise,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";
import { MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES } from "#veryfront/agent/conversation/run-event-limits.ts";
import { runWithToolCallOccurrences } from "#veryfront/runtime/tool-call-occurrence.ts";
import { runWithRecoveryToolExecutionPolicy } from "#veryfront/runtime/execution-ownership-guard.ts";
import { startManagedRecoveryLifetime } from "./managed-recovery-lifetime.ts";
import { runWithExecutionOwnershipGuard } from "#veryfront/runtime/execution-ownership-guard.ts";
import {
  getManagedRecoveryInputClaims,
  takeManagedRecoveryRunSession,
} from "./managed-recovery-input.ts";
import {
  revokePlatformDependencyOwner,
  runWithPlatformDependencyOwner,
} from "#veryfront/agent/service/auth.ts";
import { bindHostedAgentPauseLifetime } from "#veryfront/agent/hosted/manual-pause-credential.ts";
import { copyToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import type {
  RemoteToolSource,
  ToolDefinition,
  ToolDiscoveryMetadata,
} from "#veryfront/tool/types.ts";
import { readRegisteredMcpServer } from "#veryfront/tool/registered-mcp-server.ts";
import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { withMcpListingScope } from "#veryfront/agent/runtime/mcp-ask-scope.ts";
import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  invalidateHostedAgentPauseSettlement,
  isHostedAgentPauseAcknowledged,
  recordHostedAgentPauseCleanup,
  recordHostedAgentPauseFlush,
  settleHostedAgentPause,
} from "#veryfront/agent/hosted/manual-pause-settlement.ts";
import type { RunStopSettlement } from "./run-stop-registry.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { convertRuntimeMessagesToProviderMessagesWithSource } from "#veryfront/agent/runtime/provider-history-source.ts";
import {
  appendPrivateArray,
  slicePrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { readStreamMasking } from "#veryfront/agent/agent-security-config.ts";
import { getAgentExecutionConfig } from "#veryfront/agent/runtime/execution-config.ts";
import {
  isVeryfrontCloudRuntimeModel,
  type ProviderToolSchemaTarget,
  resolveConfiguredAgentModel,
  resolveProviderToolSchemaTarget,
} from "#veryfront/agent/runtime/model-resolution.ts";
import { revokeModelRuntimeResolver } from "#veryfront/agent/runtime/model-transport.ts";
import { readVeryfrontCloudModelFacts } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { resolveVisibleRegistryTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
  markTrustedHostToolSet,
} from "#veryfront/tool/host-tool-provenance.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import { renamedPlatformToolNameCounterpart } from "#veryfront/tool/platform-tool-renames.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import {
  confirmsApprovedStarts,
  confirmStartWithPlatform,
} from "#veryfront/tool/platform-start-confirmation.ts";
import {
  type ConfirmApprovedToolStart,
  createApprovedToolStarts,
} from "#veryfront/tool/approval-start-gate.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import {
  type Agent,
  type AgentMessage as Message,
  type AgentResponse,
  AgentRuntime,
  type AgentSystem,
  getRuntimeAgentMarkdownDefinition,
} from "#veryfront/agent";
import { normalizeAgUiRuntimeMessages } from "#veryfront/agent/ag-ui/runtime-support.ts";
import {
  createProviderAwareAgentSystemResolver,
  getEffectiveAgentSystem,
  resolveAgentSystem,
  resolveAgentSystemFromResolvedBase,
} from "#veryfront/agent/runtime/effective-agent-system.ts";
import { flattenSystemInstructions } from "#veryfront/agent/runtime/tool-inventory.ts";
import {
  compactForStep,
  estimateOverhead,
  type HistoricalToolOutputCompactionDiagnostic,
} from "#veryfront/chat/message-prep.ts";
import {
  createRuntimeMcpSourceCleanup,
  getRuntimeRemoteToolSources,
  type RuntimeRemoteToolConfig,
} from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import {
  buildRuntimeUsageTraceAttributes,
  type RuntimeUsageTraceInput,
} from "#veryfront/agent/runtime/trace-usage.ts";
import { getProviderNativeToolNames } from "#veryfront/agent/runtime/provider-native-tool-inventory.ts";
import { selectProviderCompatibleToolNames } from "#veryfront/agent/runtime/provider-tool-compat.ts";
import {
  INVOKE_AGENT_TOOL_ID,
  isFrameworkChildRunTool,
  isFrameworkInvokeAgentTool,
} from "#veryfront/agent/runtime/agent-delegation.ts";
import {
  convertProviderMessagesToAgentRuntimeMessages,
} from "#veryfront/agent/runtime/message-adapter.ts";
import type {
  AgentServiceSandboxToolsOptions,
  AgentServiceSandboxToolsResult,
} from "#veryfront/sandbox/agent-service-tools.ts";
import { createAgentServiceSandboxTools } from "#veryfront/sandbox/agent-service-tools.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import {
  type SandboxShellToolsProvider,
  SandboxShellToolsProviderName,
} from "#veryfront/extensions/sandbox/index.ts";
import { resolveHostedRuntimeAllowedToolNames } from "#veryfront/agent/hosted/runtime-essential-tools.ts";
import { toStableRunErrorCode } from "#veryfront/agent/hosted/trace-attributes.ts";
import {
  createToolsFromHostDefinitions,
  isToolVisibleTo,
  type Tool,
  type ToolExecutionContext,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { skillRegistry } from "#veryfront/skill/registry.ts";
import {
  addSpanEvent,
  markSpanFailed,
  setSpanAttributes,
  withSpan,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { snapshotJsonSchemaObject } from "#veryfront/schemas/schema-input.ts";
import {
  clientRunFrame,
  createStreamTransformState,
  finalizeRunEvents,
  formatAgUiEvent,
  mapRuntimeEventToAgUi,
  parseSseJsonEvents,
} from "./ag-ui-sse.ts";
import type { AgentRunEvent, AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import {
  createAgentRunEventTimingAnchor,
  createTimedAgentRunEventSink,
} from "#veryfront/runtime/model-call-context.ts";
import { stampAgUiEventTiming } from "#veryfront/agent/ag-ui/encoder.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { bindRunIdentity } from "#veryfront/runtime/run-identity.ts";
import {
  AgentRunCancelledError,
  type AgentRunSessionManager,
  type RunServingIdentity,
} from "./session-manager.ts";
import {
  composeInternalAgentRunSystemPrompt,
  getInternalAgentStudioRunContext,
} from "./run-system-prompt.ts";
import type { RuntimeRunAgentInput } from "./schema.ts";
import { serverLogger } from "#veryfront/utils";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { type ProviderReplayCheckpoint } from "#veryfront/agent/runtime/provider-replay.ts";
import {
  getProviderReplayInvokeAgentToolCallsSchema,
  projectRunToolFilter,
  type ProviderReplayInvokeAgentToolCall,
  type ProviderReplayInvokeAgentToolName,
  type ProviderReplayTurnFailure,
} from "#veryfront/agent/runtime/runtime-tool-config.ts";
import { type CreditLimit, isCreditLimitKind } from "#veryfront/chat/credit-limit.ts";
import { DURABLE_RUN_EVENT_PERSISTENCE_FAILED } from "#veryfront/errors";
import type { ProviderReplayCheckpointPersister } from "./provider-replay-checkpoint-persister.ts";
import { createVeryfrontCloudInferenceModelResolver } from "#veryfront/agent/hosted/inference-credential.ts";
import { resolveVeryfrontInferenceApiBaseUrlFromHostEnv } from "#veryfront/platform/cloud/resolver.ts";
import { streamWithAgentRuntimeDispatch } from "#veryfront/agent/runtime/index.ts";
import { restoreTrustedHostedRuntimeHistory } from "#veryfront/agent/runtime/trusted-hosted-history.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { AgentManualPause } from "#veryfront/agent/runtime/manual-pause.ts";
import {
  createDelegatedChildRunScope,
  type DelegatedChildRunAuthority,
  type DelegatedChildRunScope,
} from "./delegated-child-run.ts";

const getAnyObjectSchema = defineSchema((v) => v.record(v.string(), v.unknown()));
const anyObjectSchema = lazySchema(getAnyObjectSchema) as Schema<Record<string, unknown>>;
const runtimeInferenceCredentials = createPrivateWeakStore<object, string>();
const runtimeManualPauseCapabilities = createPrivateWeakStore<object, AgentManualPause>();
const runtimeChildRunAuthorities = createPrivateWeakStore<object, DelegatedChildRunAuthority>();
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicHasOwn = Object.hasOwn;
const IntrinsicSetHas = Set.prototype.has;
const _Set = Set;
const IntrinsicArrayIsArray = Array.isArray;
const providerReplayEncoder = new TextEncoder();
const IntrinsicTextEncoderEncode = TextEncoder.prototype.encode;
const IntrinsicDateNow = Date.now;
const logger = serverLogger.component("internal-agent-run-stream");
const PROJECT_AGENT_SANDBOX_BASH_TOOL_NAME = "bash";
const INTERNAL_AGENT_RUNTIME_HEARTBEAT_INTERVAL_MS = 25_000;
const INTERNAL_AGENT_RUNTIME_HEARTBEAT_FRAME = new TextEncoder().encode(
  ": internal-agent-runtime-heartbeat\n\n",
);
/**
 * SSE frame name carrying AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED to veryfront-api. Not an
 * AG-UI event: veryfront-api persists it under its own event type rather than
 * folding it into the run's public event sequence.
 *
 * These two frame names are a private channel the API matches exactly, so they
 * stay as they are even though the payload `type` each frame carries uses the
 * canonical past-tense name. Renaming a frame needs the API to accept the new
 * name first.
 */
export const MODEL_CALL_CONTEXT_SSE_EVENT_NAME = "AgentRunModelCallContext";
export const PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME = "AgentRunProviderReplayTurnComplete";
export const PROVIDER_REPLAY_PROTOCOL_HEADER = "X-Veryfront-Provider-Replay-Protocol";

type RuntimeFilteredAgent = Agent & {
  config:
    & Agent["config"]
    & {
      __vfForwardedIntegrationToolDefs?: ForwardedToolDef[];
      __vfProviderReplayInvokeAgentToolNames?: ProviderReplayInvokeAgentToolName[];
    }
    & RuntimeRemoteToolConfig;
};

type SandboxShellToolsExtensionModule = {
  createBashSandboxShellToolsProvider: AgentServiceSandboxToolsOptions["createBashTool"];
};

/**
 * An approval has its own deadline: the run's session stays open while one is pending, so a wait
 * longer than the session's idle timeout is not cut short.
 */
function holdSessionWhileWaiting(gate: ToolApprovalGate, hold: () => () => void): ToolApprovalGate {
  return inheritAccountApprovalRules(async (request, signal) => {
    const release = hold();
    try {
      return await gate(request, signal);
    } finally {
      release();
    }
  }, gate);
}

function getAgentAllowedRemoteToolNames(agent: Agent): string[] {
  const raw = (agent.config as Agent["config"] & RuntimeRemoteToolConfig).__vfAllowedRemoteTools;
  return Array.isArray(raw) && raw.every((toolName) => typeof toolName === "string") ? raw : [];
}

/**
 * Explicit `false` entries in the agent's tool map are authoritative denials.
 * Remote grants and forwarded integration tool definitions are appended to
 * the runtime tool surface independently of the merged tool map, so denied
 * names must be subtracted from them too or a denied remote tool would stay
 * discoverable and callable.
 */
export function getExplicitlyDeniedToolNames(agent: Agent): ReadonlySet<string> {
  const configuredTools = agent.config.tools;
  if (!configuredTools || configuredTools === true) {
    return new _Set<string>();
  }

  return new _Set(
    Object.entries(configuredTools)
      .filter(([, entry]) => entry === false)
      .map(([toolName]) => toolName),
  );
}

const PLATFORM_TOOL_NAME_PREFIX = "veryfront__";

/**
 * The reserved platform name of the other name of a renamed platform tool, or
 * `undefined` for a name outside the renamed pairs.
 */
function reservedRenamedPlatformToolName(toolName: string): string | undefined {
  const renamedToolName = renamedPlatformToolNameCounterpart(toolName);
  if (renamedToolName === undefined) return undefined;
  return isReservedPlatformToolName(renamedToolName)
    ? renamedToolName
    : `${PLATFORM_TOOL_NAME_PREFIX}${renamedToolName}`;
}

/**
 * Resolve the run tool allowlist against the agent's boolean selectors: an
 * allowlisted selector also admits the reserved platform name that serves it.
 * An entry for either name of a renamed platform tool admits that platform
 * tool under its reserved name only, so it never admits a project tool that
 * carries the other name.
 */
export function resolveRuntimeToolAllowlist(
  requestedToolAllowlist: ReadonlySet<string> | null,
  configuredTools: Agent["config"]["tools"],
  sourceAllowedRemoteToolNames: readonly string[],
): Set<string> | null {
  if (requestedToolAllowlist === null) return null;
  const allowlist = new Set(requestedToolAllowlist);
  const admit = (reservedName: string | undefined) => {
    if (reservedName !== undefined && sourceAllowedRemoteToolNames.includes(reservedName)) {
      allowlist.add(reservedName);
    }
  };
  admitListedRenamedPlatformTools(allowlist, requestedToolAllowlist, sourceAllowedRemoteToolNames);
  if (!configuredTools || configuredTools === true) return allowlist;
  for (const [name, entry] of Object.entries(configuredTools)) {
    if (entry !== true) continue;
    for (const selected of allowlistedSelectorNames(name, requestedToolAllowlist)) {
      admit(`${PLATFORM_TOOL_NAME_PREFIX}${selected}`);
    }
  }
  return allowlist;
}

/**
 * Admit the reserved platform name that serves an allowlisted reserved name of
 * a renamed platform tool, when the platform lists it under the other name.
 */
function admitListedRenamedPlatformTools(
  allowlist: Set<string>,
  requestedToolAllowlist: ReadonlySet<string>,
  listedPlatformToolNames: readonly string[],
): void {
  for (const name of requestedToolAllowlist) {
    if (!isReservedPlatformToolName(name)) continue;
    const renamed = reservedRenamedPlatformToolName(name);
    if (renamed !== undefined && listedPlatformToolNames.includes(renamed)) allowlist.add(renamed);
  }
}

/**
 * The names a boolean selector is allowlisted under: its own name and the
 * other name of its pair, when the allowlist holds either of them.
 */
function allowlistedSelectorNames(
  name: string,
  requestedToolAllowlist: ReadonlySet<string>,
): string[] {
  const renamed = renamedPlatformToolNameCounterpart(name);
  const names = renamed === undefined ? [name] : [name, renamed];
  return names.some((candidate) => requestedToolAllowlist.has(candidate)) ? names : [];
}

function hasTrustedAgentToolDeclaration(agent: Agent, toolName: string): boolean {
  const configuredTools = agent.config.tools;
  if (configuredTools === true) {
    const registryTool = toolRegistry.get(toolName);
    return Boolean(
      registryTool && isToolVisibleTo(registryTool, { agentId: agent.id }) ||
        getAgentAllowedRemoteToolNames(agent).includes(toolName),
    );
  }
  if (!isRecord(configuredTools) || !Object.hasOwn(configuredTools, toolName)) {
    return false;
  }
  const entry = configuredTools[toolName];
  return entry === true || Boolean(entry && typeof entry === "object");
}

function mergeRemoteToolNames(source: string[], forwarded: string[]): string[] {
  const merged = new Set<string>();
  for (const toolName of source) {
    merged.add(toolName);
  }
  for (const toolName of forwarded) {
    merged.add(toolName);
  }
  return [...merged];
}

export interface RuntimeAgentStreamExecutionDeps {
  sessionManager: AgentRunSessionManager;
  /** Recorded on the run session so direct-to-pod cancel and resume spans can carry it. */
  servingIdentity?: RunServingIdentity;
  localTools?: Record<string, Tool | boolean>;
  projectAgentSandbox?: {
    apiUrl?: string;
    authToken?: string;
    branchId?: string | null;
    projectId?: string | null;
    sandboxEndpoint?: string;
  };
  /** Set by the host only after it verified this run's terminal capability for the sandbox project. */
  runIdBindsToolAuthorization?: boolean;
  /** Canonical run UUID the host verified with that capability; approval asks are filed on it. */
  verifiedRunId?: string;
  /**
   * Confirms the start of an approved call; it runs only once it did. With `CONFIRM_APPROVED_TOOL_STARTS`
   * or agent isolation on, the platform that keeps the run's approvals is asked by default.
   */
  confirmApprovedToolStart?: ConfirmApprovedToolStart;
  /** Canonical run UUID the host verified with the run's terminal capability; recorded in runtime context. */
  canonicalRunId?: string;
  createBashTool?: AgentServiceSandboxToolsOptions["createBashTool"];
  createAgentServiceSandboxTools?: (
    input: AgentServiceSandboxToolsOptions,
  ) => Promise<AgentServiceSandboxToolsResult>;
  createRuntime?: (
    agent: Agent,
    mergedTools: Agent["config"]["tools"],
  ) => {
    stream: (
      messages: Message[],
      context?: Record<string, unknown>,
      callbacks?: {
        onFinish?: (response: AgentResponse) => void;
        onUsage?: (usage: RuntimeUsageTraceInput) => void;
        /** Reports the producer's own settlement, including its cleanup, as stop evidence. */
        onStreamCompletion?: (completion: Promise<void>) => void;
      },
      modelOverride?: string,
      maxOutputTokensOverride?: number,
      abortSignal?: AbortSignal,
    ) => Promise<ReadableStream<Uint8Array>>;
  };
  providerReplayCheckpointEmissionEnabled?: boolean;
  streamedPIIInheritanceSupported?: boolean;
  providerReplayCheckpoints?: readonly ProviderReplayCheckpoint[];
  persistProviderReplayCheckpoint?: ProviderReplayCheckpointPersister;
}

/** @internal Bind a verified gateway credential without exposing it on the run input or deps. */
export function registerRuntimeInferenceCredential(
  input: RuntimeRunAgentInput,
  credential: string,
): void {
  runtimeInferenceCredentials.set(input, credential);
}

/** @internal Bind the verified run a delegated agent is admitted under, off the run input and deps. */
export function registerRuntimeChildRunAuthority(
  input: RuntimeRunAgentInput,
  authority: DelegatedChildRunAuthority,
): void {
  runtimeChildRunAuthorities.set(input, authority);
}

/** @internal Install exact-dispatch pause authority after the server verifies the envelope. */
export function registerRuntimeManualPause(
  input: RuntimeRunAgentInput,
  capability: AgentManualPause,
): void {
  runtimeManualPauseCapabilities.set(input, capability);
}

/**
 * The model ID and wire surface the run converts tool schemas for. A run-scoped
 * inference credential reads its own served catalog, so the wire surface comes
 * from the facts of a model built for that credential once its catalog loads.
 */
async function resolveRunToolSchemaTarget(
  executionModel: string,
  inferenceAuthToken: string | undefined,
  abortSignal: AbortSignal,
): Promise<ProviderToolSchemaTarget> {
  const target = resolveProviderToolSchemaTarget(executionModel);
  if (!inferenceAuthToken || !target.model?.startsWith("veryfront-cloud/")) return target;
  const scopedTarget: ProviderToolSchemaTarget = { model: target.model };
  const resolveModelRuntime = createVeryfrontCloudInferenceModelResolver(inferenceAuthToken, {
    apiBaseUrl: resolveVeryfrontInferenceApiBaseUrlFromHostEnv(),
  });
  try {
    const model = resolveModelRuntime(target.model);
    if (model === undefined) return scopedTarget;
    // A failed catalog load leaves the facts the run's own model starts with.
    await Promise.resolve(model.prepare?.(abortSignal)).catch(() => {});
    const wireSurface = readVeryfrontCloudModelFacts(model)?.surface;
    return wireSurface === undefined ? scopedTarget : { ...scopedTarget, wireSurface };
  } catch {
    return scopedTarget;
  } finally {
    revokeModelRuntimeResolver(resolveModelRuntime);
  }
}

function getRuntimeInferenceCredential(input: RuntimeRunAgentInput): string | undefined {
  return runtimeInferenceCredentials.get(input);
}

const controlPlaneInjectedTools = createPrivateWeakStore<Tool, true>();

function createInjectedStudioTool(
  runId: string,
  toolName: string,
  description: string | undefined,
  parameters: Record<string, unknown> | undefined,
  outputSchema: Record<string, unknown> | undefined,
  sessionManager: AgentRunSessionManager,
): Tool {
  // Disclosure metadata only: an unusable declaration is omitted, never trusted or fatal.
  const outputSchemaJson = outputSchema === undefined
    ? undefined
    : snapshotJsonSchemaObject(outputSchema);
  const tool: Tool = {
    id: toolName,
    type: "function",
    description: description ?? toolName,
    inputSchema: anyObjectSchema,
    inputSchemaJson: (parameters ??
      { type: "object", properties: {}, additionalProperties: true }) as Tool["inputSchemaJson"],
    ...(outputSchemaJson ? { outputSchemaJson } : {}),
    execute: async (_input, context) => {
      const toolCallId = typeof context?.toolCallId === "string" ? context.toolCallId : null;
      if (!toolCallId) {
        throw new Error(`Missing toolCallId for injected tool "${toolName}"`);
      }

      sessionManager.prepareForToolResult(runId, toolCallId);
      const waitResult = await sessionManager.waitForToolResult(runId, toolCallId);
      if (waitResult.isError) {
        throw new Error(
          typeof waitResult.result === "string"
            ? waitResult.result
            : JSON.stringify(waitResult.result),
        );
      }
      return waitResult.result;
    },
  };
  controlPlaneInjectedTools.set(tool, true);
  return controlPlaneNames.some((name) => toolName === `veryfront__${name}`)
    ? markTrustedHostToolProvenance(tool)
    : tool;
}

const controlPlaneNames = [
  "form_input",
  "invoke_agent",
  "web_search",
  "web_fetch",
  "studio_todo_write",
];

const controlPlaneNameSet = new _Set(controlPlaneNames);

// Control-plane tools and the reserved `veryfront__` platform namespace are
// executed or aliased server-side, so they never count as client tools.
function isPlatformToolName(toolName: string): boolean {
  return isReservedPlatformToolName(toolName) ||
    IntrinsicReflectApply(IntrinsicSetHas, controlPlaneNameSet, [toolName]);
}

const CANONICAL_INVOKE_AGENT_TOOL_ID = `veryfront__${INVOKE_AGENT_TOOL_ID}`;

const CHILD_RUN_CONTROL_PLANE_TOOL_NAMES = new Set([
  INVOKE_AGENT_TOOL_ID,
  CANONICAL_INVOKE_AGENT_TOOL_ID,
]);

/**
 * Tool names whose calls run a child agent: control-plane delegation, or the
 * framework's invoke_agent and `agent_{id}` delegate tools. A custom or registry
 * tool that merely shares such a name is not one.
 */
function resolveChildRunToolNames(mergedTools: Agent["config"]["tools"]): Set<string> {
  const names = new Set<string>();
  if (!mergedTools) return names;
  const entries = mergedTools === true ? toolRegistry.getAll() : Object.entries(mergedTools);
  for (const [toolName, entry] of entries) {
    const tool = entry === true ? toolRegistry.get(toolName) : entry;
    if (
      isFrameworkChildRunTool(tool) ||
      (CHILD_RUN_CONTROL_PLANE_TOOL_NAMES.has(toolName) && isRecord(tool) &&
        controlPlaneInjectedTools.get(tool as Tool) === true)
    ) {
      names.add(toolName);
    }
  }
  return names;
}

function resolveControlPlaneInvokeAgentToolNames(
  mergedTools: Agent["config"]["tools"],
): ProviderReplayInvokeAgentToolName[] {
  const names: ProviderReplayInvokeAgentToolName[] = [];
  if (!mergedTools || mergedTools === true) return names;
  for (const toolName of CHILD_RUN_CONTROL_PLANE_TOOL_NAMES) {
    const entry = mergedTools[toolName];
    const tool = entry === true ? toolRegistry.get(toolName) : entry;
    if (isRecord(tool) && controlPlaneInjectedTools.get(tool as Tool) === true) {
      appendPrivateArray(names, [toolName as ProviderReplayInvokeAgentToolName]);
    }
  }
  return names;
}

/**
 * Counts failed tool calls, and those that ran a child agent, and keeps the
 * first stable RunError code from a run's AG-UI events.
 */
function createRunOutcomeTracker(childRunToolNames: ReadonlySet<string>) {
  const childRunToolCallIds = new Set<string>();
  let terminalErrorCode: string | undefined;
  let toolErrorCount = 0;
  let childRunErrorCount = 0;
  return {
    observe(event: string, payload: Record<string, unknown>): void {
      const { toolCallId } = payload;
      if (
        event === "ToolCallStart" && typeof toolCallId === "string" &&
        typeof payload.toolCallName === "string" && childRunToolNames.has(payload.toolCallName)
      ) {
        childRunToolCallIds.add(toolCallId);
      } else if (event === "ToolCallResult" && payload.isError === true) {
        toolErrorCount++;
        if (typeof toolCallId === "string" && childRunToolCallIds.has(toolCallId)) {
          childRunErrorCount++;
        }
      } else if (event === "RunError") {
        terminalErrorCode ??= toStableRunErrorCode(payload.code);
      }
    },
    terminalErrorCode: () => terminalErrorCode,
    spanAttributes: () => ({
      "agent.run.tool_error_count": toolErrorCount,
      "agent.run.child_run_error_count": childRunErrorCount,
    }),
    logFields: () => ({ toolErrorCount, childRunErrorCount }),
  };
}

function isExplicitlyDeniedToolName(
  agent: Agent,
  deniedToolNames: ReadonlySet<string>,
  toolName: string,
  localTools?: Record<string, Tool | boolean>,
): boolean {
  if (deniedToolNames.has(toolName)) return true;
  // A `false` entry for either name of a renamed platform tool, in either
  // spelling, denies the platform tool under both names. Only a reserved
  // platform name is matched this way, so a project tool is denied by the
  // exact name written and by nothing else.
  if (isReservedPlatformToolName(toolName)) {
    const renamedToolName = renamedPlatformToolNameCounterpart(toolName);
    if (
      renamedToolName !== undefined &&
      (deniedToolNames.has(toolName.slice(PLATFORM_TOOL_NAME_PREFIX.length)) ||
        deniedToolNames.has(renamedToolName) ||
        deniedToolNames.has(renamedToolName.slice(PLATFORM_TOOL_NAME_PREFIX.length)))
    ) {
      return true;
    }
  }
  for (const name of controlPlaneNames) {
    if (toolName !== name && toolName !== `veryfront__${name}`) continue;
    const projectTool = localTools?.[name] ?? resolveVisibleRegistryTool(name, agent.id);
    if (!projectTool && (deniedToolNames.has(name) || deniedToolNames.has(`veryfront__${name}`))) {
      return true;
    }
  }
  const registryTool = toolRegistry.get(toolName);
  return Boolean(
    registryTool &&
      isToolVisibleTo(registryTool, { agentId: agent.id }) &&
      registryTool.shortName !== undefined &&
      deniedToolNames.has(registryTool.shortName),
  );
}

export function buildMergedTools(
  agent: Agent,
  input: RuntimeRunAgentInput,
  sessionManager: AgentRunSessionManager,
  availableForwardedToolNames?: string[],
  availableLocalTools?: Record<string, Tool | boolean>,
) {
  if (agent.config.tools === false) return false;
  const serverResolvedProjectToolNames = getServerResolvedProjectToolNames(input.forwardedProps);
  const explicitlyDeniedToolNames = getExplicitlyDeniedToolNames(agent);
  // A markdown `tools: true` + `deniedTools` agent fails closed on the
  // server-executed tools the control plane injects. Client tools run on the
  // caller, so they still merge unless the agent denies them by name.
  const markdownDefinition = getRuntimeAgentMarkdownDefinition(agent);
  const failClosedUnrestrictedSelector = markdownDefinition?.tools === true &&
    Boolean(markdownDefinition.deniedTools?.length);
  // Concrete source definitions stay authoritative, and so do explicit `false`
  // denials: a request-injected tool must not resurrect a tool the agent
  // author switched off by name (mirroring the AG-UI merge path).
  const authoritativeSourceToolNames = agent.config.tools && agent.config.tools !== true
    ? new _Set(
      Object.entries(agent.config.tools)
        .filter(([, entry]) => (entry && typeof entry === "object") || entry === false)
        .map(([toolName]) => toolName),
    )
    : new _Set<string>();
  // When the trusted agent configuration declares delegation and the control
  // plane also declares invoke_agent, the control plane owns the execution: it
  // parks the run on the tool call and runs the child itself. The injected
  // wait-for-result tool must replace the config-owned local implementation,
  // otherwise the local tool settles with its own result and the agent loop
  // starts a model call whose output the parked run discards. An explicit
  // `invoke_agent: false` stays authoritative and is not a declaration, and a
  // custom inline tool that merely shares the name keeps executing.
  const configuredInvokeAgent = isRecord(agent.config.tools)
    ? agent.config.tools[INVOKE_AGENT_TOOL_ID]
    : undefined;
  const configuredCanonicalInvokeAgent = isRecord(agent.config.tools)
    ? agent.config.tools[CANONICAL_INVOKE_AGENT_TOOL_ID]
    : undefined;
  const controlPlaneOwnsDelegation = configuredInvokeAgent === true ||
    isFrameworkInvokeAgentTool(configuredInvokeAgent);
  const controlPlaneOwnsCanonicalDelegation = configuredCanonicalInvokeAgent === true ||
    isFrameworkInvokeAgentTool(configuredCanonicalInvokeAgent);
  const injectedTools = Object.fromEntries(
    input.tools
      .map((tool) =>
        tool.name === INVOKE_AGENT_TOOL_ID &&
          (controlPlaneOwnsCanonicalDelegation || controlPlaneOwnsDelegation)
          ? { ...tool, name: CANONICAL_INVOKE_AGENT_TOOL_ID }
          : tool
      )
      .filter((tool) =>
        (!failClosedUnrestrictedSelector || !isPlatformToolName(tool.name)) &&
        (!authoritativeSourceToolNames.has(tool.name) ||
          (tool.name === INVOKE_AGENT_TOOL_ID && controlPlaneOwnsDelegation) ||
          (tool.name === CANONICAL_INVOKE_AGENT_TOOL_ID &&
            controlPlaneOwnsCanonicalDelegation)) &&
        !isExplicitlyDeniedToolName(
          agent,
          explicitlyDeniedToolNames,
          tool.name,
          availableLocalTools,
        ) &&
        !serverResolvedProjectToolNames.has(tool.name)
      )
      .map((tool) => [
        tool.name,
        createInjectedStudioTool(
          input.runId,
          tool.name,
          tool.description,
          tool.inputSchema ?? tool.parameters,
          tool.outputSchema,
          sessionManager,
        ),
      ]),
  );

  if (!agent.config.tools) {
    return Object.keys(injectedTools).length ? injectedTools : undefined;
  }

  const sourceAllowedRemoteToolNames = getAgentAllowedRemoteToolNames(agent);

  if (agent.config.tools === true) {
    const merged: Record<string, Tool | boolean> = {};
    for (const [toolId, registryTool] of toolRegistry.getAll()) {
      // Owner-aware: another agent's owned tool never enters this agent's
      // model tool definitions.
      if (!isToolVisibleTo(registryTool, { agentId: agent.id })) {
        continue;
      }
      merged[toolId] = true;
    }
    for (const toolName of sourceAllowedRemoteToolNames) {
      merged[toolName] = true;
    }
    // Injected Studio tools win: an unmarked forwarded name keeps its
    // wait-for-tool-result wrapper so the frontend handler still runs. Server
    // authority is opted into by name via serverResolvedProjectTools, which
    // filters the name out of injectedTools above.
    return { ...merged, ...injectedTools };
  }

  const declaresExternalMcpServer =
    agent.config.mcpServers?.some((server) =>
      isRecord(server) && Object.hasOwn(server, "transport")
    ) === true;
  const merged: Record<string, Tool | boolean> = {};
  for (const [toolName, entry] of Object.entries(agent.config.tools)) {
    if (entry === true) {
      // Registry lookups are owner-aware: another agent's owned tool behaves
      // as if it does not exist for this agent.
      const visibleRegistryTool = resolveVisibleRegistryTool(toolName, agent.id);
      const renamedPlatformToolName = reservedRenamedPlatformToolName(toolName);
      const serverResolvedProjectTool = serverResolvedProjectToolNames.has(toolName)
        ? visibleRegistryTool
        : undefined;
      if (
        serverResolvedProjectTool ||
        visibleRegistryTool ||
        availableLocalTools?.[toolName] ||
        availableForwardedToolNames?.includes(toolName) ||
        sourceAllowedRemoteToolNames.includes(toolName)
      ) {
        merged[toolName] = availableLocalTools?.[toolName] ?? serverResolvedProjectTool ??
          (visibleRegistryTool?.ownerAgentId ? visibleRegistryTool : true);
      } else if (sourceAllowedRemoteToolNames.includes(`veryfront__${toolName}`)) {
        // Platform discovery publishes canonical names for legacy boolean selectors.
        merged[`veryfront__${toolName}`] = true;
      } else if (
        renamedPlatformToolName !== undefined &&
        sourceAllowedRemoteToolNames.includes(renamedPlatformToolName) &&
        !isExplicitlyDeniedToolName(
          agent,
          explicitlyDeniedToolNames,
          renamedPlatformToolName,
          availableLocalTools,
        )
      ) {
        // A selector stored under either name of a renamed platform tool
        // selects the tool that platform discovery lists under the other name.
        // Only the reserved platform name is selected, never a project tool
        // that carries the other name.
        merged[renamedPlatformToolName] = true;
      } else if (declaresExternalMcpServer) {
        // No local, forwarded or platform tool serves this name, but the agent's
        // own external MCP server may: the runtime lists it per step. Keep the
        // selection so the step resolves it there, or reports it as unknown,
        // exactly as a local run does, instead of dropping it silently here.
        merged[toolName] = true;
      }
      continue;
    }

    if (entry && typeof entry === "object") {
      if (
        isFrameworkInvokeAgentTool(entry) && injectedTools[CANONICAL_INVOKE_AGENT_TOOL_ID]
      ) continue;
      merged[toolName] = entry;
    }
  }

  // A `false` entry for either name of a renamed platform tool also drops a
  // selection or a trusted host binding of that platform tool stored under the
  // other name or spelling.
  for (const toolName of Object.keys(merged)) {
    if (
      (merged[toolName] === true || hasTrustedHostToolProvenance(merged[toolName])) &&
      isReservedPlatformToolName(toolName) &&
      renamedPlatformToolNameCounterpart(toolName) !== undefined &&
      isExplicitlyDeniedToolName(agent, explicitlyDeniedToolNames, toolName, availableLocalTools)
    ) delete merged[toolName];
  }

  const filtered = { ...merged, ...injectedTools };
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

async function loadDefaultCreateBashTool(): Promise<
  AgentServiceSandboxToolsOptions["createBashTool"]
> {
  const provider = tryResolve<SandboxShellToolsProvider>(SandboxShellToolsProviderName);
  if (provider) return provider;

  const { createBashSandboxShellToolsProvider } = await importFirstPartyExtensionModule<
    SandboxShellToolsExtensionModule
  >(
    "ext-sandbox-shell-tools",
    "@veryfront/ext-sandbox-shell-tools",
  );
  return createBashSandboxShellToolsProvider;
}

function getStringProperty(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

type InternalAgentRunTraceAttributes = Record<string, string | number | boolean | undefined>;

function compactTraceAttributes(
  attributes: InternalAgentRunTraceAttributes,
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ),
  ) as Record<string, string | number | boolean>;
}

/**
 * Builds the run's usage attributes, marking a total that is only a lower bound.
 *
 * `agent.run.usage_is_floor` records *where the number came from*: the run never
 * delivered a final response, so the figure is the accumulator's running total and
 * the model call in flight at the error or abort may already have been billed
 * without ever reporting usage.
 *
 * It is deliberately not gated on the run's outcome. A run can finish with a
 * complete total and still be marked failed: on an empty assistant turn `onFinish`
 * delivers the exact total, and only then does `finalizeAgUiEventsUnstamped`
 * (src/agent/ag-ui/encoder.ts) raise `EMPTY_ASSISTANT_OUTPUT` and set
 * `sawTerminalError`. An outcome gate would stamp that exact total as a floor. The
 * converse is just as wrong: a run that dies on the cancelled or failed branch
 * *after* `onFinish` fired publishes a complete total, and marking it
 * unconditionally would understate what the span actually knows.
 *
 * It is also deliberately not `agent.usage.capture_status`, which is the provider's
 * verdict on a single call's usage payload ("complete" | "partial" | "missing") and
 * has consumers that read it that way; overwriting it would report a genuinely
 * "missing" capture as "partial".
 *
 * The marker qualifies a total, so it is emitted only when there is one: a run with
 * no usage attributes at all must not look like one whose spend was under-captured.
 */
function buildRunUsageTraceAttributes(input: {
  completedUsage: RuntimeUsageTraceInput | null | undefined;
  accumulatedUsage: RuntimeUsageTraceInput | null | undefined;
}): Record<string, string | number | boolean> {
  const usageIsFloor = input.completedUsage === undefined || input.completedUsage === null;
  const attributes = buildRuntimeUsageTraceAttributes(
    usageIsFloor ? input.accumulatedUsage : input.completedUsage,
  );

  return usageIsFloor && Object.keys(attributes).length > 0
    ? { ...attributes, "agent.run.usage_is_floor": true }
    : attributes;
}

function buildInternalAgentRunTraceAttributes(input: {
  runInput: RuntimeRunAgentInput;
  agent: Agent;
  deps: RuntimeAgentStreamExecutionDeps;
  status?: "running" | "completed" | "failed" | "cancelled";
}): Record<string, string | number | boolean> {
  const forwardedProps = input.runInput.forwardedProps;
  const scheduleId = forwardedProps
    ? getStringProperty(forwardedProps, ["schedule_id", "scheduleId"])
    : undefined;
  const scheduleName = forwardedProps
    ? getStringProperty(forwardedProps, ["schedule_name", "scheduleName"])
    : undefined;

  return compactTraceAttributes({
    "agent.id": input.agent.id,
    "run.id": input.runInput.runId,
    "thread.id": input.runInput.threadId,
    "parent.run.id": input.runInput.parentRunId,
    "project.id": input.deps.projectAgentSandbox?.projectId ?? undefined,
    "schedule.id": scheduleId,
    "schedule.name": scheduleName,
    "run.trigger.kind": scheduleId ? "schedule" : undefined,
    "run.trigger.id": scheduleId,
    "agent.run.status": input.status,
    "gen_ai.operation.name": "chat",
    "gen_ai.agent.id": input.agent.id,
  });
}

function getAgentSandboxConfig(
  agent: Agent,
): { sandboxId?: string; sandboxEndpoint?: string; projectId?: string } {
  const config = agent.config as Agent["config"] & { sandbox?: unknown };
  if (!isRecord(config.sandbox)) {
    return {};
  }

  return {
    sandboxId: getStringProperty(config.sandbox, ["id", "sandboxId", "sessionId"]),
    sandboxEndpoint: getStringProperty(config.sandbox, ["endpoint", "sandboxEndpoint"]),
    projectId: getStringProperty(config.sandbox, ["projectId"]),
  };
}

function createIdempotentAsyncCleanup(
  cleanup?: () => Promise<void>,
): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return () => {
    cleanupPromise ??= cleanup ? resolvePrivatePromise().then(cleanup) : resolvePrivatePromise();
    return cleanupPromise;
  };
}

function selectedSandboxToolNames(
  toolName: string,
  agent: Agent,
  deps: RuntimeAgentStreamExecutionDeps,
): string[] {
  const tools = agent.config.tools;
  if (!isRecord(tools)) return [];
  const canonicalName = `veryfront__${toolName}`;
  if (tools[canonicalName] === false) return [];
  const projectTool = deps.localTools?.[toolName] ?? resolveVisibleRegistryTool(toolName, agent.id);
  const hasProjectTool = Boolean(
    projectTool &&
      (projectTool === true || isToolVisibleTo(projectTool, { agentId: agent.id })),
  );
  if (!hasProjectTool && tools[toolName] === false) return [];
  return [
    ...(!hasProjectTool && tools[toolName] === true ? [toolName] : []),
    ...(tools[canonicalName] === true ? [canonicalName] : []),
  ];
}

async function buildProjectAgentSandboxTools(input: {
  agent: Agent;
  deps: RuntimeAgentStreamExecutionDeps;
}): Promise<{ tools?: Record<string, Tool | boolean>; closeSandbox?: () => Promise<void> }> {
  if (
    selectedSandboxToolNames(PROJECT_AGENT_SANDBOX_BASH_TOOL_NAME, input.agent, input.deps)
      .length === 0
  ) {
    return {};
  }

  const sandboxConfig =
    await resolveWorkerAgentSandbox(input.agent.config.sandbox, input.deps.projectAgentSandbox) ??
      getAgentSandboxConfig(input.agent);
  const createBashTool = input.deps.createBashTool ?? await loadDefaultCreateBashTool();
  const createSandboxTools = input.deps.createAgentServiceSandboxTools ??
    createAgentServiceSandboxTools;
  const sandboxResult = await createSandboxTools({
    createBashTool,
    ...(input.deps.projectAgentSandbox?.apiUrl
      ? { apiUrl: input.deps.projectAgentSandbox.apiUrl }
      : {}),
    ...(input.deps.projectAgentSandbox?.authToken
      ? { authToken: input.deps.projectAgentSandbox.authToken }
      : {}),
    ...(sandboxConfig.sandboxId
      ? { sandboxId: sandboxConfig.sandboxId, deleteOnClose: false }
      : {}),
    ...(sandboxConfig.sandboxEndpoint ?? input.deps.projectAgentSandbox?.sandboxEndpoint
      ? {
        sandboxEndpoint: sandboxConfig.sandboxEndpoint ??
          input.deps.projectAgentSandbox?.sandboxEndpoint,
      }
      : {}),
    getProjectId: () => sandboxConfig.projectId ?? input.deps.projectAgentSandbox?.projectId,
  });
  const closeSandbox = createIdempotentAsyncCleanup(() => sandboxResult.closeSandbox());

  try {
    const declaredTools = input.agent.config.tools;
    const selectedHostTools = isRecord(declaredTools)
      ? Object.fromEntries(
        Object.entries(sandboxResult.tools).flatMap(([toolName, definition]) => {
          return selectedSandboxToolNames(toolName, input.agent, input.deps).map((
            name,
          ) => [name, definition]);
        }),
      )
      : {};
    const configuredTools = createToolsFromHostDefinitions(
      markTrustedHostToolSet(selectedHostTools),
    );
    if (
      !configuredTools[PROJECT_AGENT_SANDBOX_BASH_TOOL_NAME] &&
      !configuredTools[`veryfront__${PROJECT_AGENT_SANDBOX_BASH_TOOL_NAME}`]
    ) {
      await closeSandbox();
      return {};
    }

    return {
      tools: configuredTools,
      closeSandbox,
    };
  } catch (error) {
    await observePrivatePromise(closeSandbox()).catch((cleanupError) => {
      logger.warn("Internal agent runtime sandbox cleanup failed during materialization", {
        agentId: input.agent.id,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    });
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getAllowedRemoteToolNames(
  forwardedProps: RuntimeRunAgentInput["forwardedProps"],
): string[] | undefined {
  const runtimeOverrides = isRecord(forwardedProps?.runtimeOverrides)
    ? forwardedProps.runtimeOverrides
    : null;
  if (!runtimeOverrides || !Object.hasOwn(runtimeOverrides, "allowedTools")) {
    return undefined;
  }
  const allowedTools = runtimeOverrides.allowedTools;
  if (!Array.isArray(allowedTools)) {
    return [];
  }
  return allowedTools.every((toolName) => typeof toolName === "string") ? allowedTools : [];
}

function getForwardedMaxOutputTokens(
  forwardedProps: RuntimeRunAgentInput["forwardedProps"],
): number | undefined {
  const value = forwardedProps?.maxOutputTokens;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Reads the restrictive `runtimeOverrides.toolAllowlist` override.
 *
 * Unlike `runtimeOverrides.allowedTools` — which this path treats as an
 * additive grant list (Studio forwards integration/studio tool names it wants
 * attached on top of the agent's own surface) — `toolAllowlist` is a hard
 * restriction: the model-visible tool set of the run is intersected with it.
 * Scheduled automations declare it via schedule `input.runtimeOverrides` for
 * defense in depth. Returns null when absent (no restriction); a present but
 * malformed value fails closed to an empty allowlist.
 */
function getRuntimeToolAllowlist(
  forwardedProps: RuntimeRunAgentInput["forwardedProps"],
): ReadonlySet<string> | null {
  const runtimeOverrides = isRecord(forwardedProps?.runtimeOverrides)
    ? forwardedProps.runtimeOverrides
    : null;
  if (!runtimeOverrides || !Object.hasOwn(runtimeOverrides, "toolAllowlist")) {
    return null;
  }
  const toolAllowlist = runtimeOverrides.toolAllowlist;
  if (!Array.isArray(toolAllowlist)) {
    return new Set();
  }
  return new Set(
    toolAllowlist.filter((toolName): toolName is string =>
      typeof toolName === "string" && toolName.length > 0
    ),
  );
}

/**
 * Intersects the merged run tool set with the restrictive tool allowlist.
 * Skill runtime tools are preserved for every agent. Delegation tools are
 * preserved only when the agent has at least one visible skill and its trusted
 * configuration declares delegation, mirroring the hosted chat runtime.
 *
 * The allowlist bounds this run's direct tool surface only: preserved skill
 * delegation tools (`invoke_agent`) can spawn child runs whose tool assembly
 * derives from the child agent's own config and is not capped by this run's
 * allowlist. Strict schedules must exclude delegation via agent config.
 */
function applyRuntimeToolAllowlist(
  mergedTools: Agent["config"]["tools"],
  toolAllowlist: ReadonlySet<string> | null,
  agent: Agent,
): Agent["config"]["tools"] {
  if (!toolAllowlist || !mergedTools) {
    return mergedTools;
  }
  if (mergedTools === true) {
    // buildMergedTools always expands `tools: true` into a concrete record,
    // so this is unreachable; if that invariant ever breaks, fail closed
    // rather than silently skipping enforcement.
    return {};
  }
  const hasVisibleSkills = skillRegistry.hasVisibleSkills({ agentId: agent.id });
  const localToolNames = Object.keys(mergedTools);
  const allowedToolNames = resolveHostedRuntimeAllowedToolNames({
    allowedToolNames: toolAllowlist,
    localToolNames,
    trustedLocalToolNames: localToolNames.filter((name) =>
      hasTrustedHostToolProvenance(mergedTools[name])
    ),
    ...(hasVisibleSkills ? { availableSkillIds: ["*"] } : {}),
  });
  if (!allowedToolNames) {
    return mergedTools;
  }
  // The shared resolver never appends delegation to a request-derived
  // allowlist. Preserve invoke_agent only when the trusted agent configuration
  // declared it; caller-injected entries in mergedTools cannot establish that
  // provenance. An empty allowlist stays deny-all, and explicit delegation
  // denial still strips the tool below.
  const canPreserveConfigDelegation = hasVisibleSkills && allowedToolNames.size > 0;
  const preservesLegacyDelegation = canPreserveConfigDelegation &&
    hasTrustedAgentToolDeclaration(agent, INVOKE_AGENT_TOOL_ID);
  const preservesCanonicalDelegation = canPreserveConfigDelegation &&
    hasTrustedAgentToolDeclaration(agent, CANONICAL_INVOKE_AGENT_TOOL_ID);
  return Object.fromEntries(
    Object.entries(mergedTools).filter(([toolName, entry]) =>
      allowedToolNames.has(toolName) ||
      (preservesLegacyDelegation && toolName === INVOKE_AGENT_TOOL_ID) ||
      (preservesCanonicalDelegation && toolName === CANONICAL_INVOKE_AGENT_TOOL_ID &&
        hasTrustedHostToolProvenance(entry))
    ),
  );
}

function applyDelegationAuthority(
  mergedTools: Agent["config"]["tools"],
  allowDelegation: RuntimeRunAgentInput["allowDelegation"],
): Agent["config"]["tools"] {
  if (allowDelegation !== false || !mergedTools || mergedTools === true) {
    return mergedTools;
  }

  const filtered = Object.fromEntries(
    Object.entries(mergedTools).filter(([toolName]) =>
      toolName !== INVOKE_AGENT_TOOL_ID && toolName !== `veryfront__${INVOKE_AGENT_TOOL_ID}`
    ),
  );
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function getRequiredLocalToolNames(input: {
  mergedTools: Agent["config"]["tools"];
  availableLocalTools: Record<string, Tool | boolean>;
  agent: Agent;
}): string[] {
  if (!input.mergedTools || input.mergedTools === true) {
    return [];
  }

  return Object.entries(input.mergedTools)
    .filter(([toolName, entry]) => {
      if (entry && typeof entry === "object") {
        return true;
      }
      if (Object.hasOwn(input.availableLocalTools, toolName)) {
        return true;
      }
      const registryTool = toolRegistry.get(toolName);
      return Boolean(registryTool && isToolVisibleTo(registryTool, { agentId: input.agent.id }));
    })
    .map(([toolName]) => toolName);
}

interface ForwardedToolDef {
  registeredMcpServer?: ToolDefinition["registeredMcpServer"];
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  /** Declared result contract; disclosure metadata only. */
  outputSchema?: Record<string, unknown>;
  discovery?: ToolDiscoveryMetadata;
}

function getForwardedIntegrationToolDefinitions(
  forwardedProps: RuntimeRunAgentInput["forwardedProps"],
): ForwardedToolDef[] | undefined {
  const runtimeOverrides = isRecord(forwardedProps?.runtimeOverrides)
    ? forwardedProps.runtimeOverrides
    : null;
  if (!runtimeOverrides) return undefined;
  const defs = runtimeOverrides.integrationToolDefinitions;
  if (!Array.isArray(defs) || defs.length === 0) return undefined;
  return defs.filter(
    (def): def is ForwardedToolDef =>
      typeof def === "object" &&
      def !== null &&
      typeof def.name === "string" &&
      typeof def.description === "string",
  ).map((def) => {
    const registeredMcpServer = readRegisteredMcpServer(def);
    const forwarded: ForwardedToolDef = {
      ...(registeredMcpServer === undefined ? {} : { registeredMcpServer }),
      name: def.name,
      description: def.description,
      parameters: def.inputSchema ?? def.parameters ?? { type: "object", properties: {} },
      ...(isRecord(def.outputSchema) ? { outputSchema: def.outputSchema } : {}),
    };
    copyToolDiscoveryMetadata(def, forwarded);
    return forwarded;
  });
}

function getRemoteToolDiscoveryContext(input: {
  agent: Agent;
  runInput: RuntimeRunAgentInput;
  deps: RuntimeAgentStreamExecutionDeps;
  abortSignal: AbortSignal;
}): ToolExecutionContext {
  return {
    ...signalFields(input.abortSignal),
    agentId: input.agent.id,
    runId: input.runInput.runId,
    ...(input.deps.projectAgentSandbox?.authToken
      ? { authToken: input.deps.projectAgentSandbox.authToken }
      : {}),
    ...(input.deps.projectAgentSandbox?.projectId
      ? { projectId: input.deps.projectAgentSandbox.projectId }
      : {}),
    ...(input.deps.projectAgentSandbox === undefined
      ? {}
      : { branch: input.deps.projectAgentSandbox.branchId }),
    ...(input.runInput.parentRunId ? { parentRunId: input.runInput.parentRunId } : {}),
    ...(input.runInput.state !== undefined ? { state: input.runInput.state } : {}),
    context: input.runInput.context,
    forwardedProps: input.runInput.forwardedProps,
  };
}

async function getDeclaredRemoteSourceToolNames(input: {
  agent: Agent;
  runInput: RuntimeRunAgentInput;
  deps: RuntimeAgentStreamExecutionDeps;
  abortSignal: AbortSignal;
}): Promise<{ toolNames: string[]; platformToolNames: string[] }> {
  const sources = getRuntimeRemoteToolSources(input.agent.config);
  await using _remoteMcpCleanup = createRuntimeMcpSourceCleanup(sources);
  if (!sources?.length) {
    return { toolNames: [], platformToolNames: [] };
  }

  const context = getRemoteToolDiscoveryContext(input);
  const toolNames = new Set<string>();
  // Names listed by a source with established platform provenance.
  const platformToolNames = new Set<string>();
  const inspect = async (source: RemoteToolSource) => {
    const listedBy = hasTrustedPlatformSource(source)
      ? [toolNames, platformToolNames]
      : [toolNames];
    try {
      for (const definition of await source.listTools(context)) {
        if (typeof definition.name === "string" && definition.name.length > 0) {
          for (const names of listedBy) names.add(definition.name);
        }
      }
    } catch (error) {
      logger.warn("Failed to inspect remote tool source for restrictive allowlist fallback", {
        runId: input.runInput.runId,
        agentId: input.agent.id,
        sourceId: source.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  await withMcpListingScope(async () => {
    for (const source of sources) await inspect(source);
  });
  return { toolNames: [...toolNames], platformToolNames: [...platformToolNames] };
}

function compactRuntimeMessagesForStream(
  messages: Message[],
  systemPrompt: AgentSystem,
  toolCount: number,
  preserveSourceMessageIds: readonly string[] | undefined,
  logContext: { runId: string; agentId: string },
): Message[] {
  const systemText = typeof systemPrompt === "string"
    ? systemPrompt
    : flattenSystemInstructions(systemPrompt);
  const outputDiagnostics: HistoricalToolOutputCompactionDiagnostic[] = [];
  const compacted = compactForStep(
    convertRuntimeMessagesToProviderMessagesWithSource(messages),
    estimateOverhead(systemText, toolCount),
    {
      historicalToolInputRetention: { preserveSourceMessageIds, outputDiagnostics },
    },
  );
  if (outputDiagnostics.length > 0) {
    logger.debug("Internal agent historical tool outputs compacted", {
      ...logContext,
      toolOutputCompactions: outputDiagnostics,
    });
  }
  return convertProviderMessagesToAgentRuntimeMessages(compacted) as Message[];
}

/**
 * Relays run events produced by the runtime into the run's SSE stream.
 *
 * The first model call is dispatched while `runtime.stream()` is still being
 * awaited, before there is a controller to enqueue into, so events raised
 * before `attach` are buffered and replayed once the stream opens.
 */
function relayedRunEventName(
  event: AgentRunEvent,
): "RuntimeEventRecorded" | typeof MODEL_CALL_CONTEXT_SSE_EVENT_NAME {
  return event.type === "RUNTIME_EVENT_RECORDED"
    ? "RuntimeEventRecorded"
    : MODEL_CALL_CONTEXT_SSE_EVENT_NAME;
}

function createModelCallContextRelay(
  timing: Parameters<typeof createTimedAgentRunEventSink>[1],
  persist?: AgentRunEventSink,
): {
  sink: AgentRunEventSink;
  attach: (emit: (event: AgentRunEvent) => void) => void;
} {
  const buffered: AgentRunEvent[] = [];
  let emit: ((event: AgentRunEvent) => void) | undefined;
  return {
    sink: createTimedAgentRunEventSink((event) => {
      const forward = () => {
        if (emit) emit(event);
        else buffered.push(event);
      };
      if (!persist) {
        forward();
        return;
      }
      return chainPrivatePromise(resolvePrivatePromise(), () => persist(event)).then((receipt) => {
        forward();
        return receipt;
      });
    }, timing),
    attach: (next) => {
      emit = next;
      for (const event of buffered.splice(0)) next(event);
    },
  };
}

type ProviderReplayPrivateFrame = {
  event: string;
  payload: Record<string, unknown>;
};

/** Error carrying the run error code the provider failure was classified with. */
type ProviderReplayTurnError = Error & {
  vfRunErrorCode?: string;
  vfRunErrorLimit?: CreditLimit;
};

/** Read the classified run error code a failed replay boundary carried. */
function readProviderReplayTurnErrorCode(error: unknown): string | undefined {
  const code = (error as ProviderReplayTurnError | null)?.vfRunErrorCode;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

/**
 * Read the credit limit kind a failed replay boundary carried.
 *
 * Re-read defensively rather than trusted: the error travels as a plain
 * property, so only one of the three registered kinds reaches the RunError.
 */
function readProviderReplayTurnErrorLimit(error: unknown): CreditLimit | undefined {
  const kind = (error as ProviderReplayTurnError | null)?.vfRunErrorLimit?.kind;
  return isCreditLimitKind(kind) ? { kind } : undefined;
}

function createProviderReplayCheckpointRelay(): {
  complete: (
    messageId: string,
    invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[],
    callerFiltersStreamedPII?: boolean,
  ) => Promise<void>;
  fail: (failure?: ProviderReplayTurnFailure) => Promise<void>;
  endInput: () => void;
  takeCompletedTurn: () => Promise<ProviderReplayPrivateFrame[]>;
  hasCompletedTurn: () => boolean;
} {
  let buffered: ProviderReplayPrivateFrame[] = [];
  let resolvePending:
    | ((frames: ProviderReplayPrivateFrame[]) => void)
    | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  let terminalError: ProviderReplayTurnError | undefined;
  let inputEnded = false;

  const takeReadyTurn = (): ProviderReplayPrivateFrame[] | undefined => {
    for (let index = 0; index < buffered.length; index++) {
      if (buffered[index]?.event !== PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME) continue;
      const frames = slicePrivateArray(buffered, 0, index + 1);
      buffered = slicePrivateArray(buffered, index + 1);
      return frames;
    }
    return undefined;
  };
  const resolveIfReady = () => {
    if (!resolvePending) return;
    const frames = takeReadyTurn();
    if (!frames) return;
    const resolve = resolvePending;
    resolvePending = undefined;
    rejectPending = undefined;
    resolve(frames);
  };

  return {
    complete: async (messageId, invokeAgentToolCalls, callerFiltersStreamedPII) => {
      const validatedInvokeAgentToolCalls = invokeAgentToolCalls === undefined
        ? undefined
        : getProviderReplayInvokeAgentToolCallsSchema().parse(invokeAgentToolCalls);
      appendPrivateArray(buffered, [{
        event: PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME,
        payload: {
          type: "AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED",
          messageId,
          ...(callerFiltersStreamedPII !== undefined ? { callerFiltersStreamedPII } : {}),
          ...(validatedInvokeAgentToolCalls
            ? { invokeAgentToolCalls: validatedInvokeAgentToolCalls }
            : {}),
        },
      }]);
      resolveIfReady();
    },
    fail: async (failure) => {
      if (terminalError) return;
      // Carry the runtime's already-sanitized cause instead of manufacturing a
      // message: the parked boundary waiter is what the consumer surfaces, so a
      // fixed string here masks the real provider failure. The fallback stays
      // neutral — a caller that reports no cause (a cancellation, a Veryfront
      // persistence failure) must not be attributed to the provider.
      terminalError = new Error(
        failure?.message ?? "Provider replay turn failed before its boundary",
      );
      if (failure?.code) terminalError.vfRunErrorCode = failure.code;
      // Which credit limit refused the request travels with the cause, so the
      // durable RunError can name it instead of making the client match text.
      if (failure?.limit) terminalError.vfRunErrorLimit = { kind: failure.limit.kind };
      buffered.length = 0;
      const reject = rejectPending;
      resolvePending = undefined;
      rejectPending = undefined;
      reject?.(terminalError);
    },
    endInput: () => {
      inputEnded = true;
      if (rejectPending) {
        const reject = rejectPending;
        resolvePending = undefined;
        rejectPending = undefined;
        reject(new Error("Runtime stream ended before its provider replay boundary"));
      }
    },
    takeCompletedTurn: () => {
      if (terminalError) return Promise.reject(terminalError);
      const frames = takeReadyTurn();
      if (frames) return Promise.resolve(frames);
      if (inputEnded) {
        return Promise.reject(
          new Error("Runtime stream ended before its provider replay boundary"),
        );
      }
      if (resolvePending) {
        return Promise.reject(new Error("Provider replay turn boundary already has a waiter"));
      }
      return new Promise((resolve, reject) => {
        resolvePending = resolve;
        rejectPending = reject;
      });
    },
    hasCompletedTurn: () =>
      somePrivateArray(
        buffered,
        (frame) => frame.event === PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME,
      ),
  };
}

export async function createRuntimeAgentStreamResponse(
  input: RuntimeRunAgentInput,
  agent: Agent,
  deps: RuntimeAgentStreamExecutionDeps,
): Promise<Response> {
  const revokeHostedKnowledge = captureHostedKnowledgeRevocation();
  logger.info("Starting internal agent runtime stream", {
    runId: input.runId,
    threadId: input.threadId,
    agentId: agent.id,
    messageCount: input.messages.length,
    toolCount: input.tools.length,
    contextCount: input.context.length,
  });
  assertDetachedExecutionCurrent(input);
  const projectWriter = getProjectEventWriter(input);
  const managedClaims = getManagedRecoveryInputClaims(input);
  const managedRecovery = managedClaims
    ? takeManagedRecoveryRunSession(input) ?? await deps.sessionManager.startManagedRecoveryRun({
      runId: input.runId,
      threadId: input.threadId,
      servingIdentity: deps.servingIdentity,
      claims: managedClaims,
    })
    : undefined;
  const abortSignal = managedRecovery?.signal ?? deps.sessionManager.startRun({
    runId: input.runId,
    threadId: input.threadId,
    servingIdentity: deps.servingIdentity,
  });
  bindDetachedExecutionCancellation(input, () => {
    deps.sessionManager.cancelRun(input.runId, abortSignal);
  });
  const recoveryStreamBarrier = managedRecovery?.writer
    ? createRecoveryStreamBarrier(abortSignal)
    : undefined;
  let recoveryLifetime: Awaited<ReturnType<typeof startManagedRecoveryLifetime>> | undefined;
  // A tool declared with `approval` asks a checker through this run's input requests. Only a
  // run the host bound to the project can hold them; any other run keeps failing closed.
  const approvalApi = deps.runIdBindsToolAuthorization === true && deps.verifiedRunId &&
      deps.projectAgentSandbox?.projectId && deps.projectAgentSandbox.apiUrl &&
      deps.projectAgentSandbox.authToken
    ? {
      apiUrl: deps.projectAgentSandbox.apiUrl,
      authToken: deps.projectAgentSandbox.authToken,
      runId: deps.verifiedRunId,
    }
    : undefined;
  const confirmStart = deps.confirmApprovedToolStart ??
    (approvalApi && confirmsApprovedStarts() ? confirmStartWithPlatform(approvalApi) : undefined);
  const starts = confirmStart && createApprovedToolStarts(confirmStart);
  const trackApprovals = (gate: ToolApprovalGate) => starts ? starts.gate(gate) : gate;
  const requestToolApproval = approvalApi
    ? holdSessionWhileWaiting(
      trackApprovals(createInputRequestApprovalGate(approvalApi)),
      () => deps.sessionManager.holdRun(input.runId),
    )
    : undefined;
  // The gate keys each decision by the call's occurrence, so a provider that reuses a call id in a
  // later turn gets a new decision instead of the earlier one.
  const withManagedOccurrences = <T>(operation: () => T): T => {
    const attempt = () => starts ? starts.run(operation) : operation();
    return managedRecovery || projectWriter || requestToolApproval
      ? runWithToolCallOccurrences(attempt)
      : attempt();
  };
  try {
    if (managedRecovery) {
      if (!managedRecovery.writer) {
        throw new Error("Managed recovery requires its private acknowledged writer");
      }
      if (managedRecovery.snapshot && !managedRecovery.snapshot.runtimeContinuation) {
        throw new Error("Managed recovery requires acknowledged actual runtime continuation state");
      }
      managedRecovery.writer.bindSignal(abortSignal);
      recoveryLifetime = managedRecovery.lifetime;
      await recoveryLifetime.assertCurrent();
      if (managedRecovery.snapshot?.version === 2) {
        restoreDetachedExecutionText(
          input,
          decodeNativeText(managedRecovery.snapshot),
          managedRecovery.snapshot.runtimeContinuation?.completed === true,
        );
      }
    }
  } catch (error) {
    revokeHostedKnowledge();
    deps.sessionManager.failRun(input.runId, abortSignal);
    managedRecovery?.settle();
    projectWriter?.close();
    throw error;
  }
  projectWriter?.bindSignal(abortSignal);
  const drainAndCloseProjectWriter = async () => {
    if (!projectWriter) return;
    try {
      await projectWriter.flush();
    } catch (error) {
      logger.warn("Project event writer flush failed before close", {
        runId: input.runId,
        agentId: agent.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      projectWriter.close();
    }
  };
  const manualPause = runtimeManualPauseCapabilities.get(input);
  if (manualPause) {
    bindDetachedExecutionPause(input, () => isHostedAgentPauseAcknowledged(manualPause));
  }
  let settledStop: (outcome?: RunStopSettlement) => void;
  try {
    if (manualPause) bindHostedAgentPauseLifetime(manualPause, abortSignal);
    settledStop = deps.sessionManager.stopRegistry.register(input.runId, () => {
      if (manualPause) {
        invalidateHostedAgentPauseSettlement(
          manualPause,
          new Error("Internal agent stop requested"),
        );
      }
      deps.sessionManager.cancelRun(input.runId, abortSignal);
    });
  } catch (error) {
    revokeHostedKnowledge();
    revokePlatformDependencyOwner(input);
    deps.sessionManager.failRun(input.runId, abortSignal);
    recoveryLifetime?.stop();
    managedRecovery?.settle();
    projectWriter?.close();
    throw error;
  }
  let producerCompletion: Promise<void> | undefined;
  let runtimeInvocationStarted = false;

  let completedResponse: AgentResponse | null = null;
  // Running usage total, updated after every model call. A run that dies mid-stream
  // never delivers a final response, so this is the only spend figure it can report.
  let accumulatedUsage: RuntimeUsageTraceInput | null = null;
  // A clean completion keeps today's semantics: completedResponse.usage IS the run's
  // accumulated total. The accumulator only matters when the run never finished, and
  // that difference -- not the run's outcome -- is what the floor marker publishes.
  const resolveRunUsageAttributes = (): Record<string, string | number | boolean> =>
    buildRunUsageTraceAttributes({
      completedUsage: completedResponse?.usage,
      accumulatedUsage,
    });
  // One callbacks object for both dispatch branches. The override branch is the only
  // one a unit test can drive, so separate literals would let the production
  // (framework dispatch) wiring be deleted with the whole suite still green.
  const runtimeStreamCallbacks = {
    onFinish: (response: AgentResponse) => {
      completedResponse = response;
    },
    onUsage: (usage: RuntimeUsageTraceInput) => {
      accumulatedUsage = usage;
    },
  };
  let runtimeStream: ReadableStream<Uint8Array>;
  let closeSandbox = createIdempotentAsyncCleanup();
  const timing = createAgentRunEventTimingAnchor();
  const modelCallContextRelay = createModelCallContextRelay(
    timing,
    managedRecovery?.writer?.persistRunEvent ?? projectWriter?.persistRunEvent,
  );
  if (deps.canonicalRunId) bindRunIdentity(modelCallContextRelay.sink, deps.canonicalRunId);
  const providerReplayCheckpointRelay = createProviderReplayCheckpointRelay();
  let sourceObservationFrames: readonly string[] = [];
  let shouldEmitProviderReplayCheckpoints = false;
  let childRunToolNames = new Set<string>();
  let controlPlaneInvokeAgentToolNames = new Set<ProviderReplayInvokeAgentToolName>();
  let delegatedChildRuns: DelegatedChildRunScope | undefined;
  try {
    projectWriter?.bindObservationSink(modelCallContextRelay.sink);
    managedRecovery?.writer?.bindObservationSink(modelCallContextRelay.sink);
    // Framework execution starts here, before resolving authored prompts or tools.
    // Override streams cannot attest entry, even if they emit lookalike metadata.
    const runtimeFactory = IntrinsicHasOwn(deps, "createRuntime") ? deps.createRuntime : undefined;
    if (!runtimeFactory && !managedRecovery && projectWriter?.persistProjectEntry) {
      await projectWriter.persistProjectEntry(
        captureHostedAgentRuntimeContext(modelCallContextRelay.sink),
      );
      assertDetachedExecutionCurrent(input);
    }
    const executionModel = getAgentExecutionConfig(agent.config).model ??
      resolveConfiguredAgentModel();
    const forwardedAllowedRemoteToolNames = getAllowedRemoteToolNames(input.forwardedProps);
    const sourceAllowedRemoteToolNames = getAgentAllowedRemoteToolNames(agent);
    const sourceRemoteFilterBase = Object.hasOwn(agent.config, "__vfAllowedRemoteTools")
      ? sourceAllowedRemoteToolNames
      : undefined;
    const grantedRemoteToolNames = agent.config.tools === false
      ? []
      : forwardedAllowedRemoteToolNames === undefined
      ? sourceRemoteFilterBase
      : mergeRemoteToolNames(
        sourceAllowedRemoteToolNames,
        forwardedAllowedRemoteToolNames,
      );
    const requestedToolAllowlist = getRuntimeToolAllowlist(input.forwardedProps);
    const runtimeToolAllowlist = resolveRuntimeToolAllowlist(
      requestedToolAllowlist,
      agent.config.tools,
      sourceAllowedRemoteToolNames,
    );
    if (runtimeToolAllowlist === null && forwardedAllowedRemoteToolNames !== undefined) {
      logger.debug(
        "runtimeOverrides.allowedTools is additive on internal runs; use runtimeOverrides.toolAllowlist to restrict the run tool surface",
        { runId: input.runId, agentId: agent.id },
      );
    }
    const explicitlyDeniedToolNames = getExplicitlyDeniedToolNames(agent);
    const forwardedIntegrationToolDefsWithDenied = getForwardedIntegrationToolDefinitions(
      input.forwardedProps,
    );
    const forwardedIntegrationToolDefs = explicitlyDeniedToolNames.size === 0
      ? forwardedIntegrationToolDefsWithDenied
      : forwardedIntegrationToolDefsWithDenied?.filter(
        (tool) =>
          !isExplicitlyDeniedToolName(agent, explicitlyDeniedToolNames, tool.name, deps.localTools),
      );
    const availableForwardedToolNames = forwardedIntegrationToolDefs?.map((tool) => tool.name);
    // A restrictive toolAllowlist caps remote exposure too: it intersects the
    // tightest existing remote filter (forwarded grants, else the agent source's
    // own __vfAllowedRemoteTools). With neither present, discover the agent's
    // declared remote-source surface and intersect with that. A bare allowlist
    // entry can narrow actual remote sources, but never becomes an implicit
    // project-scoped integration grant (#2768).
    const declaredRemoteSourceTools = runtimeToolAllowlist !== null &&
        grantedRemoteToolNames === undefined &&
        sourceRemoteFilterBase === undefined
      ? await getDeclaredRemoteSourceToolNames({ agent, runInput: input, deps, abortSignal })
      : undefined;
    const remoteFallbackBase = declaredRemoteSourceTools?.toolNames;
    if (runtimeToolAllowlist !== null && requestedToolAllowlist !== null) {
      admitListedRenamedPlatformTools(
        runtimeToolAllowlist,
        requestedToolAllowlist,
        declaredRemoteSourceTools?.platformToolNames ?? [],
      );
    }
    const runtimeAllowedRemoteToolNames = runtimeToolAllowlist === null
      ? grantedRemoteToolNames
      : (grantedRemoteToolNames ?? sourceRemoteFilterBase ?? remoteFallbackBase ?? []).filter(
        (toolName) => runtimeToolAllowlist.has(toolName),
      );
    const denialFilteredRemoteToolNames = explicitlyDeniedToolNames.size === 0
      ? runtimeAllowedRemoteToolNames
      : runtimeAllowedRemoteToolNames?.filter(
        (toolName) =>
          !isExplicitlyDeniedToolName(agent, explicitlyDeniedToolNames, toolName, deps.localTools),
      );
    const allowedRemoteToolNames = input.allowDelegation === false
      ? denialFilteredRemoteToolNames?.filter((toolName) =>
        toolName !== INVOKE_AGENT_TOOL_ID && toolName !== `veryfront__${INVOKE_AGENT_TOOL_ID}`
      )
      : denialFilteredRemoteToolNames;
    const sandboxTools = await buildProjectAgentSandboxTools({ agent, deps });
    closeSandbox = sandboxTools.closeSandbox ?? closeSandbox;
    const availableLocalTools = {
      ...(deps.localTools ?? {}),
      ...(sandboxTools.tools ?? {}),
    };
    const mergedTools = applyDelegationAuthority(
      applyRuntimeToolAllowlist(
        buildMergedTools(
          agent,
          input,
          deps.sessionManager,
          availableForwardedToolNames,
          Object.keys(availableLocalTools).length > 0 ? availableLocalTools : undefined,
        ),
        runtimeToolAllowlist,
        agent,
      ),
      input.allowDelegation,
    );
    // Provider-native tools (e.g. web_search) are provider-side and bypass the
    // merged tool record, so cap them against the allowlist explicitly.
    const cappedProviderTools =
      runtimeToolAllowlist !== null && Array.isArray(agent.config.providerTools)
        ? agent.config.providerTools.filter(
          (toolName) => typeof toolName === "string" && runtimeToolAllowlist.has(toolName),
        )
        : undefined;
    const effectiveProviderToolNames = cappedProviderTools ??
      (Array.isArray(agent.config.providerTools)
        ? agent.config.providerTools.filter((toolName): toolName is string =>
          typeof toolName === "string"
        )
        : []);
    const modelSupportedProviderToolNames = new Set(
      getProviderNativeToolNames({
        model: executionModel,
        hosted: isVeryfrontCloudRuntimeModel(executionModel),
      }),
    );
    const providerToolNames = effectiveProviderToolNames.filter((toolName) =>
      modelSupportedProviderToolNames.has(toolName) &&
      !isExplicitlyDeniedToolName(agent, explicitlyDeniedToolNames, toolName, deps.localTools)
    );
    childRunToolNames = resolveChildRunToolNames(mergedTools);
    controlPlaneInvokeAgentToolNames = createPrivateSet(
      resolveControlPlaneInvokeAgentToolNames(mergedTools),
    );
    const mergedToolNames = mergedTools && mergedTools !== true ? Object.keys(mergedTools) : [];
    const allowedRemoteToolNameSet = new _Set(allowedRemoteToolNames ?? []);
    const forwardedToolNames = (forwardedIntegrationToolDefs?.map((def) => def.name) ?? [])
      .filter((toolName) => allowedRemoteToolNameSet.has(toolName));
    const localToolNames = getRequiredLocalToolNames({
      mergedTools,
      availableLocalTools,
      agent,
    });
    const runtimeToolNames = selectProviderCompatibleToolNames(
      [
        ...new _Set([
          ...mergedToolNames,
          ...providerToolNames,
          ...(allowedRemoteToolNames ?? []),
          ...forwardedToolNames,
        ]),
      ].sort(compareStrings),
      {
        ...await resolveRunToolSchemaTarget(
          executionModel,
          getRuntimeInferenceCredential(input),
          abortSignal,
        ),
        requiredToolNames: localToolNames,
      },
    );
    const runtimeContext = {
      threadId: input.threadId,
      runId: input.runId,
      ...(deps.projectAgentSandbox?.projectId
        ? { projectId: deps.projectAgentSandbox.projectId }
        : {}),
      ...(deps.runIdBindsToolAuthorization === true && deps.projectAgentSandbox?.projectId
        ? { runIdBindsToolAuthorization: true }
        : {}),
      ...(requestToolApproval ? { requestToolApproval } : {}),
      ...(deps.projectAgentSandbox === undefined
        ? {}
        : { branch: deps.projectAgentSandbox.branchId }),
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      ...(input.state !== undefined ? { state: input.state } : {}),
      context: input.context,
      forwardedProps: input.forwardedProps,
    };
    const authoredSystemPromise = Promise.resolve(
      runWithConsoleRun(
        input.runId,
        () => runProjectAgentCode(() => resolveAgentSystem(agent.config.system, undefined)),
      ),
    );
    const effectiveAgentSystem = getEffectiveAgentSystem(agent);
    // The base system renders one environment context, and a later block for
    // the same name is skipped. So when a run forwards an eval context and also
    // carries Studio's context item, Studio's value is the one rendered.
    const forwardedEvalEnvironmentContext = readForwardedEvalEnvironmentContext(
      input.forwardedProps,
    );
    const evalEnvironmentContext = forwardedEvalEnvironmentContext === undefined
      ? undefined
      : getInternalAgentStudioRunContext(input.context).environmentContext ??
        forwardedEvalEnvironmentContext;
    const resolveBaseSystem = async (providerOptionKey?: string) =>
      resolveAgentSystemFromResolvedBase(
        effectiveAgentSystem,
        await authoredSystemPromise,
        providerOptionKey,
        { preserveRuntimeContextMarker: true },
      );
    const resolveSystemPrompt = async (providerOptionKey?: string) => {
      // An eval's environment context replaces the agent's configured one, as
      // it does in a local eval. Studio's own context item keeps its precedence.
      const resolvedBaseSystem = evalEnvironmentContext === undefined
        ? await resolveBaseSystem(providerOptionKey)
        : await runWithEvalEnvironmentContext(
          agent.id,
          evalEnvironmentContext,
          () => resolveBaseSystem(providerOptionKey),
        );
      return composeInternalAgentRunSystemPrompt({
        agent: { ...agent, config: { ...agent.config, model: executionModel } },
        resolvedBaseSystem,
        runInput: input,
        projectId: deps.projectAgentSandbox?.projectId ?? null,
        branchId: deps.projectAgentSandbox?.branchId,
        toolNames: runtimeToolNames,
        ...(providerOptionKey ? { providerOptionKey } : {}),
      });
    };
    const systemPrompt = await resolveSystemPrompt();
    const providerReplayCheckpoints = managedRecovery?.snapshot
      ? [
        ...(managedRecovery.snapshot.initialHistoryProviderReplayCheckpoints ?? []),
        ...managedRecovery.snapshot.modelTurns.flatMap((turn) =>
          turn.providerReplayCheckpoint ? [turn.providerReplayCheckpoint] : []
        ),
      ]
      : deps.providerReplayCheckpoints ?? [];
    if (deps.providerReplayCheckpointEmissionEnabled === true && !input.messageId) {
      throw new Error(
        "Provider replay checkpoint emission requires a runtime message identity",
      );
    }
    shouldEmitProviderReplayCheckpoints = Boolean(
      input.messageId &&
        (deps.providerReplayCheckpointEmissionEnabled === true ||
          providerReplayCheckpoints.some((checkpoint) => checkpoint.messageId === input.messageId)),
    );
    if (
      shouldEmitProviderReplayCheckpoints && !managedRecovery?.writer &&
      !deps.persistProviderReplayCheckpoint
    ) {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail:
          "A trusted run-event append token is required to persist a private provider replay checkpoint",
      });
    }
    const childRunAuthority = runtimeChildRunAuthorities.get(input);
    const remoteFilter = childRunAuthority && childRunToolNames.size > 0 && allowedRemoteToolNames
      ? projectRunToolFilter(
        allowedRemoteToolNames,
        sourceRemoteFilterBase,
        createPrivateSet(childRunToolNames),
        runtimeToolAllowlist,
      )
      : allowedRemoteToolNames;
    const overrides = input.forwardedProps?.runtimeOverrides;
    const inheritMasking = isRecord(overrides) && Object.hasOwn(overrides, "filterStreamedPII") &&
      overrides.filterStreamedPII === true &&
      readStreamMasking(agent.config.security) === undefined;
    const callerFiltersStreamedPII = inheritMasking ||
      readStreamMasking(agent.config.security) === true;
    const runtimeAgent: RuntimeFilteredAgent = {
      ...agent,
      config: {
        ...agent.config,
        ...(inheritMasking ? { security: { output: { filterStreamedPII: true } } } : {}),
        model: executionModel,
        system: createProviderAwareAgentSystemResolver(resolveSystemPrompt),
        tools: mergedTools,
        // Default MCP exposure follows the authored selection, not the merged map.
        __vfAuthoredTools: agent.config.tools,
        ...(managedRecovery?.snapshot
          ? { __vfToolExposureCheckpoint: managedRecovery.snapshot.toolExposureCheckpoint }
          : {}),
        ...(Array.isArray(agent.config.providerTools) ? { providerTools: providerToolNames } : {}),
        ...(remoteFilter !== undefined ? { __vfAllowedRemoteTools: remoteFilter } : {}),
        ...(forwardedIntegrationToolDefs !== undefined
          ? { __vfForwardedIntegrationToolDefs: forwardedIntegrationToolDefs }
          : {}),
        ...(providerReplayCheckpoints.length > 0
          ? { __vfProviderReplayCheckpoints: providerReplayCheckpoints }
          : {}),
        ...(shouldEmitProviderReplayCheckpoints
          ? {
            __vfProviderReplayCheckpointMessageId: input.messageId,
            __vfPersistProviderReplayCheckpoint: (checkpoint: ProviderReplayCheckpoint) =>
              managedRecovery?.writer
                ? managedRecovery.writer.persistProviderReplayCheckpoint(checkpoint)
                : deps.persistProviderReplayCheckpoint!(checkpoint, abortSignal),
            __vfProviderReplayCheckpointPersistenceRequired: true,
          }
          : {}),
        ...(shouldEmitProviderReplayCheckpoints
          ? {
            __vfProviderReplayInvokeAgentToolNames: [...controlPlaneInvokeAgentToolNames],
            __vfProviderReplayCheckpointTurnComplete: (
              invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[],
            ) =>
              providerReplayCheckpointRelay.complete(
                input.messageId!,
                invokeAgentToolCalls,
                deps.streamedPIIInheritanceSupported === true
                  ? callerFiltersStreamedPII
                  : undefined,
              ),
            __vfProviderReplayCheckpointTurnFailed: providerReplayCheckpointRelay.fail,
          }
          : {}),
      },
    };
    sourceObservationFrames = prepareSourceObservationFrames(input, runtimeAgent.config);
    const inferenceAuthToken = getRuntimeInferenceCredential(input);
    // A host-bound run never executes a delegated agent inside itself: each delegate
    // call becomes a child run with its own model access, or is refused. The scope is
    // entered around stream(), where the framework runtime dispatches its tools; an
    // injected runtime that dispatches tools from pull() is outside it.
    const childRuns = inferenceAuthToken || childRunAuthority
      ? createDelegatedChildRunScope(childRunAuthority, abortSignal)
      : undefined;
    delegatedChildRuns = childRuns;
    const withDelegatedChildRuns = <T>(operation: () => Promise<T>): Promise<T> =>
      childRuns ? childRuns.run(operation) : operation();
    const runtimeOverride = runtimeFactory
      ? IntrinsicReflectApply(runtimeFactory, deps, [runtimeAgent, mergedTools])
      : undefined;
    const runtimeDispatch = runtimeOverride
      ? { kind: "override" as const, runtime: runtimeOverride }
      : {
        kind: "framework" as const,
        runtime: new AgentRuntime(runtimeAgent.id, runtimeAgent.config, {
          manualPause,
          ...(managedRecovery?.writer
            ? {
              persistRecoveryBoundary: managedRecovery.writer.persistBoundary,
              drainRecoveryStream: recoveryStreamBarrier!.drain,
              recoveryTextAlreadyAcknowledged: managedRecovery.snapshot?.version === 2,
              ...(managedRecovery.snapshot?.runtimeContinuation
                ? { recoveryContinuation: managedRecovery.snapshot.runtimeContinuation }
                : {}),
            }
            : {}),
          onStreamCompletion: (completion) => {
            producerCompletion = completion;
          },
          ...(input.resumeToolCall ? { resumeToolCall: input.resumeToolCall } : {}),
          ...readRunStepCounts(runtimeAgent.config, input.forwardedProps),
          ...(inferenceAuthToken
            ? {
              // This server surface has no AgentServiceConfig object to thread through, so the
              // destination comes from trusted host env. The cloud context is never consulted:
              // project code in this process can forge it and would receive the credential.
              resolveModelRuntime: createVeryfrontCloudInferenceModelResolver(inferenceAuthToken, {
                apiBaseUrl: resolveVeryfrontInferenceApiBaseUrlFromHostEnv(),
              }),
            }
            : {}),
        }),
      };
    const runtimeMessages = managedRecovery?.snapshot
      ? managedRecovery.snapshot.messages
      : restoreTrustedHostedRuntimeHistory(
        compactRuntimeMessagesForStream(
          normalizeAgUiRuntimeMessages(input.messages),
          systemPrompt,
          runtimeToolNames.length,
          input.serverResolvedTrustedHostedHistoryMessageIds,
          { runId: input.runId, agentId: agent.id },
        ),
        input.messages,
        input.serverResolvedTrustedHostedHistoryMessageIds,
      );
    const maxOutputTokens = getForwardedMaxOutputTokens(input.forwardedProps);
    if (managedRecovery) await managedRecovery.owner.assertCurrentOwnership();
    const candidateRuntimeStream = await runWithExecutionOwnershipGuard(
      async () => {
        await recoveryLifetime?.assertCurrent();
        assertDetachedExecutionCurrent(input);
      },
      () =>
        runWithRecoveryToolExecutionPolicy(
          managedRecovery?.writer?.executeTool ?? projectWriter?.executeTool,
          () =>
            withManagedOccurrences(() =>
              runWithPlatformDependencyOwner(
                input,
                () =>
                  runWithMandatoryRunEventSink(
                    modelCallContextRelay.sink,
                    () => {
                      runtimeInvocationStarted = true;
                      return runWithWorkerProjectCredential(
                        deps.projectAgentSandbox?.authToken,
                        () =>
                          withDelegatedChildRuns(() =>
                            runtimeDispatch.kind === "override"
                              ? runtimeDispatch.runtime.stream(
                                runtimeMessages,
                                runtimeContext,
                                {
                                  ...runtimeStreamCallbacks,
                                  onStreamCompletion: (completion) => {
                                    producerCompletion = completion;
                                  },
                                },
                                undefined,
                                maxOutputTokens,
                                abortSignal,
                              )
                              : streamWithAgentRuntimeDispatch(
                                runtimeDispatch.runtime,
                                runtimeMessages,
                                runtimeContext,
                                runtimeStreamCallbacks,
                                undefined,
                                maxOutputTokens,
                                abortSignal,
                              )
                          ),
                      );
                    },
                  ),
              )
            ),
        ),
    );
    if (candidateRuntimeStream.locked) {
      throw new TypeError("Internal agent runtime returned a locked stream");
    }
    runtimeStream = candidateRuntimeStream;
    logger.info("Internal agent runtime stream attached", {
      runId: input.runId,
      threadId: input.threadId,
      agentId: agent.id,
    });
  } catch (error) {
    if (!runtimeInvocationStarted) recoveryLifetime?.stop();
    delegatedChildRuns?.close();
    revokeHostedKnowledge();
    revokePlatformDependencyOwner(input);
    deps.sessionManager.failRun(input.runId, abortSignal);
    await observePrivatePromise(closeSandbox()).then(() => {
      if (producerCompletion) {
        void observePrivatePromise(producerCompletion).then(() => {
          recoveryLifetime?.stop();
          settledStop();
          managedRecovery?.settle();
          projectWriter?.close();
        }, () => {
          recoveryLifetime?.stop();
          settledStop();
          managedRecovery?.settle();
          projectWriter?.close();
        });
      } else {
        settledStop();
        // Before runtime invocation there can be no hidden producer. Once invoked,
        // a missing completion callback is ambiguous and cannot authorize replacement.
        if (!runtimeInvocationStarted) managedRecovery?.settle();
        projectWriter?.close();
      }
    }).catch((cleanupError) => {
      logger.warn("Internal agent runtime sandbox cleanup failed after setup error", {
        runId: input.runId,
        agentId: agent.id,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    });
    logger.error("Internal agent runtime stream setup failed", {
      runId: input.runId,
      threadId: input.threadId,
      agentId: agent.id,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  let clientAttached = true;
  let stopHeartbeat: (() => void) | undefined;
  const response = new ReadableStream<Uint8Array>({
    start: async (controller) => {
      await withSpan(
        "agent.run",
        async (runSpan) => {
          setSpanAttributes(
            runSpan,
            buildInternalAgentRunTraceAttributes({
              runInput: input,
              agent,
              deps,
              status: "running",
            }),
          );
          addSpanEvent(runSpan, "agent.run.started");
          const state = createStreamTransformState(timing);
          const reader = runtimeStream.getReader();
          const decoder = new TextDecoder();
          let remainder = "";
          let aborted = false;
          let readerReachedEof = false;
          let readerExitReason: unknown = new Error(
            "Internal agent runtime stream stopped before EOF",
          );
          let readerCancellation: Promise<void> | undefined;
          let readerCancellationCompleted = false;
          const runOutcome = createRunOutcomeTracker(childRunToolNames);
          let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
          stopHeartbeat = () => {
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = undefined;
            }
          };

          const enqueueIfAttached = (event: string, payload: Record<string, unknown>) => {
            observeDetachedExecutionEvent(input, event, payload);
            const [timed] = stampAgUiEventTiming(state, [{ event, payload }]);
            const encodedEvent = formatAgUiEvent(event, timed?.payload ?? payload);
            if (!clientAttached) {
              return;
            }

            try {
              controller.enqueue(encodedEvent);
            } catch {
              clientAttached = false;
            }
          };
          const enqueueHeartbeatIfAttached = () => {
            if (!clientAttached) {
              return;
            }

            try {
              controller.enqueue(INTERNAL_AGENT_RUNTIME_HEARTBEAT_FRAME);
            } catch {
              clientAttached = false;
            }
          };
          const prepareToolResultIfNeeded = (event: string, payload: Record<string, unknown>) => {
            if (
              event !== "ToolCallStart" && event !== "ToolCallArgs" &&
              event !== "ToolCallEnd"
            ) {
              return;
            }

            const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : null;
            if (!toolCallId) {
              return;
            }

            deps.sessionManager.prepareForToolResult(input.runId, toolCallId);
          };

          let presentationTail = resolvePrivatePromise();
          let presentationFailure: { error: unknown } | undefined;
          let presentationStopped = false;
          let pendingPresentationEvents = 0;
          let pendingPresentationBytes = 0;
          const throwIfAborted = () => {
            if (presentationFailure) throw presentationFailure.error;
            if (aborted || abortSignal.aborted) {
              throw new AgentRunCancelledError();
            }
          };

          const cancelReaderOnce = (reason: unknown): Promise<void> => {
            if (readerReachedEof) {
              return Promise.resolve();
            }
            readerCancellation ??= chainPrivatePromise(reader.cancel(reason), () => {
              readerCancellationCompleted = true;
            }, (error) => {
              logger.debug(
                "Internal agent runtime reader cancellation failed during cleanup",
                {
                  runId: input.runId,
                  threadId: input.threadId,
                  agentId: agent.id,
                  error: error instanceof Error ? error.message : String(error),
                },
              );
            });
            return readerCancellation;
          };

          const abortHandler = () => {
            delegatedChildRuns?.close();
            revokeHostedKnowledge();
            revokePlatformDependencyOwner(input);
            if (aborted) {
              return;
            }
            aborted = true;
            const cancellationError = new AgentRunCancelledError();
            readerExitReason = cancellationError;
            logger.debug("Internal agent runtime stream aborted", {
              runId: input.runId,
              threadId: input.threadId,
              agentId: agent.id,
            });
            void providerReplayCheckpointRelay.fail();
            void cancelReaderOnce(cancellationError);
          };

          try {
            abortSignal.addEventListener("abort", abortHandler, { once: true });
            if (abortSignal.aborted) {
              abortHandler();
            }
            enqueueIfAttached("RunStarted", {
              runId: input.runId,
              threadId: input.threadId,
              agentId: agent.id,
            });
            // Replays whatever the first model call already produced, then
            // forwards later steps as they happen. RunStarted stays first.
            for (let frameIndex = 0; frameIndex < sourceObservationFrames.length; frameIndex++) {
              const frame = sourceObservationFrames[frameIndex];
              controller.enqueue(
                IntrinsicReflectApply(IntrinsicTextEncoderEncode, providerReplayEncoder, [
                  `event: ${SOURCE_SNAPSHOT_SSE_EVENT_NAME}\ndata: ${frame}\n\n`,
                ]),
              );
            }
            modelCallContextRelay.attach((event) =>
              enqueueIfAttached(relayedRunEventName(event), event)
            );
            const enqueueProviderReplayFrame = (frame: ProviderReplayPrivateFrame) => {
              if (!clientAttached) {
                throw new Error(
                  "Provider replay checkpoint stream detached before persistence",
                );
              }
              try {
                controller.enqueue(
                  IntrinsicReflectApply(IntrinsicTextEncoderEncode, providerReplayEncoder, [
                    `event: ${frame.event}\ndata: ${
                      privateJsonStringify({
                        ...frame.payload,
                        emittedAt: IntrinsicDateNow(),
                      })
                    }\n\n`,
                  ]) as Uint8Array<ArrayBuffer>,
                );
              } catch {
                clientAttached = false;
                throw new Error(
                  "Provider replay checkpoint stream detached before persistence",
                );
              }
            };
            let providerReplayStepOpen = false;
            const flushProviderReplayTurn = async () => {
              if (!providerReplayStepOpen) return;
              const frames = await providerReplayCheckpointRelay.takeCompletedTurn();
              for (let index = 0; index < frames.length; index++) {
                const frame = frames[index]!;
                const invokeAgentToolCalls = frame.payload.invokeAgentToolCalls;
                if (IntrinsicArrayIsArray(invokeAgentToolCalls)) {
                  for (let index = 0; index < invokeAgentToolCalls.length; index++) {
                    const toolCall = invokeAgentToolCalls[index];
                    if (
                      typeof toolCall === "object" && toolCall !== null &&
                      "toolCallId" in toolCall && typeof toolCall.toolCallId === "string"
                    ) {
                      deps.sessionManager.prepareForToolResult(input.runId, toolCall.toolCallId);
                    }
                  }
                }
                enqueueProviderReplayFrame(frame);
              }
              providerReplayStepOpen = false;
            };
            const presentMappedEvent = async (
              mappedEvent: {
                event: string;
                payload: Record<string, unknown>;
              },
            ) => {
              if (mappedEvent.event === "StepStarted") {
                await flushProviderReplayTurn();
                providerReplayStepOpen = shouldEmitProviderReplayCheckpoints;
              }
              if (
                mappedEvent.event === "ToolCallStart" &&
                typeof mappedEvent.payload.toolCallName === "string" &&
                IntrinsicReflectApply(IntrinsicSetHas, controlPlaneInvokeAgentToolNames, [
                  mappedEvent.payload.toolCallName as ProviderReplayInvokeAgentToolName,
                ]) as boolean
              ) {
                await flushProviderReplayTurn();
              }
              if (mappedEvent.event === "ToolCallEnd") {
                await flushProviderReplayTurn();
              }
              if (mappedEvent.event === "RunError" && providerReplayStepOpen) {
                await providerReplayCheckpointRelay.fail();
                providerReplayStepOpen = false;
              }
              prepareToolResultIfNeeded(mappedEvent.event, mappedEvent.payload);
              runOutcome.observe(mappedEvent.event, mappedEvent.payload);
              enqueueIfAttached(mappedEvent.event, mappedEvent.payload);
            };
            const emitMappedEvent = async (
              traceEvent: { event: string; payload: Record<string, unknown> },
              occurrenceId?: string,
              observedToolResult = false,
            ) => {
              // Native recovery waits for every local admission before executing
              // a prefix skill. Replay completion can itself depend on that skill.
              // Persist while the ordered client presenter waits for replay so
              // reading the remaining admissions cannot form a circular wait.
              if (traceEvent.event === "RunError") {
                await providerReplayCheckpointRelay.fail();
              }
              await (managedRecovery?.writer ?? projectWriter)?.appendMappedEvent(
                traceEvent,
                occurrenceId,
                observedToolResult,
              );
              const mappedEvent = clientRunFrame(state, traceEvent);
              if (!mappedEvent) return;
              if (!managedRecovery?.writer || !shouldEmitProviderReplayCheckpoints) {
                await presentMappedEvent(mappedEvent);
                return;
              }
              throwIfAborted();
              const bytes = privateByteLength(encodePrivateText(privateJsonStringify(
                mappedEvent,
                null,
                undefined,
                MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
              )));
              // Bound both pending promise nodes and retained payloads. Normal
              // reading remains backpressured by each authenticated append.
              if (
                pendingPresentationEvents >= 4096 ||
                pendingPresentationBytes + bytes > MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES
              ) {
                throw new Error("Managed recovery client presentation exceeds its bound");
              }
              pendingPresentationEvents++;
              pendingPresentationBytes += bytes;
              const operation = presentationTail.then(async () => {
                if (!presentationStopped) await presentMappedEvent(mappedEvent);
              }).finally(() => {
                pendingPresentationEvents--;
                pendingPresentationBytes -= bytes;
              });
              presentationTail = operation.catch((error) => {
                presentationFailure ??= { error };
                presentationStopped = true;
                void providerReplayCheckpointRelay.fail();
                deps.sessionManager.cancelRun(input.runId, abortSignal);
                void cancelReaderOnce(error);
              });
            };
            heartbeatTimer = setInterval(
              enqueueHeartbeatIfAttached,
              INTERNAL_AGENT_RUNTIME_HEARTBEAT_INTERVAL_MS,
            );

            while (true) {
              throwIfAborted();

              // A runtime that dispatches later model calls from its pull()
              // rather than from a continuation of stream() needs the sink in
              // scope on the read that triggers the pull.
              const { done, value } = await runWithExecutionOwnershipGuard(
                async () => {
                  await recoveryLifetime?.assertCurrent();
                  assertDetachedExecutionCurrent(input);
                },
                () =>
                  runWithRecoveryToolExecutionPolicy(
                    managedRecovery?.writer?.executeTool ?? projectWriter?.executeTool,
                    () =>
                      withManagedOccurrences(() =>
                        runWithPlatformDependencyOwner(
                          input,
                          () =>
                            runWithMandatoryRunEventSink(
                              modelCallContextRelay.sink,
                              () => reader.read(),
                            ),
                        )
                      ),
                  ),
              );
              throwIfAborted();

              if (done) {
                readerReachedEof = true;
                logger.info("Internal agent runtime stream reader completed", {
                  runId: input.runId,
                  threadId: input.threadId,
                  agentId: agent.id,
                });
                break;
              }

              if (recoveryStreamBarrier?.consume(value)) continue;
              remainder += decoder.decode(value, { stream: true });
              const parsed = parseSseJsonEvents(remainder);
              remainder = parsed.remainder;

              for (const event of parsed.events) {
                for (const mappedEvent of mapRuntimeEventToAgUi(state, event)) {
                  await emitMappedEvent(
                    mappedEvent,
                    mappedEvent.event === "ToolCallStart" &&
                      typeof event.privateToolCallOccurrenceId === "string"
                      ? event.privateToolCallOccurrenceId
                      : undefined,
                    mappedEvent.event === "ToolCallStart" &&
                      event.privateObservedToolResult === true,
                  );
                }
              }
            }

            throwIfAborted();

            const trailingEvents = parseSseJsonEvents(`${remainder}\n\n`);
            for (const event of trailingEvents.events) {
              for (const mappedEvent of mapRuntimeEventToAgUi(state, event)) {
                await emitMappedEvent(
                  mappedEvent,
                  mappedEvent.event === "ToolCallStart" &&
                    typeof event.privateToolCallOccurrenceId === "string"
                    ? event.privateToolCallOccurrenceId
                    : undefined,
                  mappedEvent.event === "ToolCallStart" && event.privateObservedToolResult === true,
                );
              }
            }
            await projectWriter?.flush();

            providerReplayCheckpointRelay.endInput();
            await presentationTail;
            throwIfAborted();
            await flushProviderReplayTurn();
            while (providerReplayCheckpointRelay.hasCompletedTurn()) {
              const frames = await providerReplayCheckpointRelay.takeCompletedTurn();
              for (let index = 0; index < frames.length; index++) {
                const frame = frames[index]!;
                enqueueProviderReplayFrame(frame);
              }
            }

            for (
              const mappedEvent of manualPause && isHostedAgentPauseAcknowledged(manualPause)
                ? []
                : finalizeRunEvents(state, completedResponse)
            ) {
              runOutcome.observe(mappedEvent.event, mappedEvent.payload);
              enqueueIfAttached(mappedEvent.event, mappedEvent.payload);
            }
            const finalStatus = state.sawTerminalError ? "failed" : "completed";
            const terminalErrorCode = state.sawTerminalError
              ? runOutcome.terminalErrorCode() ?? "AgentRunTerminalError"
              : undefined;
            if (state.sawTerminalError) {
              revokeHostedKnowledge();
              deps.sessionManager.failRun(input.runId, abortSignal);
            } else {
              revokeHostedKnowledge();
              deps.sessionManager.completeRun(input.runId, abortSignal);
            }
            setSpanAttributes(runSpan, {
              ...buildInternalAgentRunTraceAttributes({
                runInput: input,
                agent,
                deps,
                status: finalStatus,
              }),
              "agent.run.final_status": finalStatus,
              "agent.run.saw_visible_output": state.sawVisibleOutput,
              "agent.run.saw_terminal_error": state.sawTerminalError,
              ...runOutcome.spanAttributes(),
              // The RunError message can carry unclassified framework error text, so only
              // the stable code leaves the process.
              ...(terminalErrorCode ? { "error.type": terminalErrorCode } : {}),
              // Carries `agent.run.usage_is_floor` when the run never delivered a final
              // response, which is not the same question as whether it ended in error:
              // an empty assistant turn reaches here with an exact total and
              // `sawTerminalError` already set by the AG-UI finalizer.
              ...resolveRunUsageAttributes(),
              ...(state.metadata.finishReason
                ? { "gen_ai.response.finish_reasons": state.metadata.finishReason }
                : {}),
            });
            addSpanEvent(
              runSpan,
              state.sawTerminalError ? "agent.run.failed" : "agent.run.completed",
            );
            const finalizedLogContext = {
              runId: input.runId,
              threadId: input.threadId,
              parentRunId: input.parentRunId,
              projectId: deps.projectAgentSandbox?.projectId ?? undefined,
              agentId: agent.id,
              status: finalStatus,
              sawVisibleOutput: state.sawVisibleOutput,
              sawTerminalError: state.sawTerminalError,
              finishReason: state.metadata.finishReason,
              ...runOutcome.logFields(),
            };
            if (terminalErrorCode) {
              markSpanFailed(runSpan, terminalErrorCode);
              logger.warn("Internal agent runtime stream finalized", {
                ...finalizedLogContext,
                errorCode: terminalErrorCode,
              });
            } else {
              logger.info("Internal agent runtime stream finalized", finalizedLogContext);
            }
          } catch (caughtError) {
            const error = presentationFailure ? presentationFailure.error : caughtError;
            if (manualPause) invalidateHostedAgentPauseSettlement(manualPause, error);
            readerExitReason = error;
            if (error instanceof AgentRunCancelledError) {
              deps.sessionManager.cancelRun(input.runId, abortSignal);
              setSpanAttributes(runSpan, {
                ...buildInternalAgentRunTraceAttributes({
                  runInput: input,
                  agent,
                  deps,
                  status: "cancelled",
                }),
                "agent.run.final_status": "cancelled",
                ...runOutcome.spanAttributes(),
                "error.type": "AgentRunCancelledError",
                "error.message": error.message,
                // The model call in flight at the abort may have been billed without
                // ever reporting usage, so an accumulator total is marked a floor.
                ...resolveRunUsageAttributes(),
              });
              addSpanEvent(runSpan, "agent.run.cancelled");
              // The control plane also cancels runtime sessions to park canonical runs for tools.
              // This is a lifecycle transition, not an execution failure.
              logger.info("Internal agent runtime session cancelled", {
                runId: input.runId,
                threadId: input.threadId,
                agentId: agent.id,
                status: "cancelled",
              });
              enqueueIfAttached("RunError", {
                code: "CANCELLED",
                message: error.message,
              });
            } else {
              revokeHostedKnowledge();
              deps.sessionManager.failRun(input.runId, abortSignal);
              const errorMessage = error instanceof Error ? error.message : String(error);
              const runErrorCode = readProviderReplayTurnErrorCode(error) ?? "RUNTIME_ERROR";
              const runErrorLimit = readProviderReplayTurnErrorLimit(error);
              setSpanAttributes(runSpan, {
                ...buildInternalAgentRunTraceAttributes({
                  runInput: input,
                  agent,
                  deps,
                  status: "failed",
                }),
                "agent.run.final_status": "failed",
                ...runOutcome.spanAttributes(),
                "error.type": runErrorCode,
                "error.cause.type": error instanceof Error ? error.name : "Error",
                "error.message": errorMessage,
                // The model call in flight at the failure may have been billed without
                // ever reporting usage, so an accumulator total is marked a floor.
                ...resolveRunUsageAttributes(),
              });
              addSpanEvent(runSpan, "agent.run.failed");
              markSpanFailed(runSpan, runErrorCode);
              logger.error("Internal agent runtime stream failed", {
                runId: input.runId,
                threadId: input.threadId,
                parentRunId: input.parentRunId,
                projectId: deps.projectAgentSandbox?.projectId ?? undefined,
                agentId: agent.id,
                errorCode: runErrorCode,
                error: errorMessage,
              });
              enqueueIfAttached("RunError", {
                code: runErrorCode,
                message: errorMessage,
                ...(runErrorLimit ? { limit: runErrorLimit } : {}),
              });
            }
          } finally {
            presentationStopped = true;
            await providerReplayCheckpointRelay.fail();
            await presentationTail;
            delegatedChildRuns?.close();
            revokeHostedKnowledge();
            revokePlatformDependencyOwner(input);
            stopHeartbeat?.();
            stopHeartbeat = undefined;
            abortSignal.removeEventListener("abort", abortHandler);
            if (!readerReachedEof) {
              await cancelReaderOnce(readerExitReason);
            }
            try {
              reader.releaseLock();
            } catch (releaseError) {
              logger.debug("Internal agent runtime reader lock release failed", {
                runId: input.runId,
                threadId: input.threadId,
                agentId: agent.id,
                error: releaseError instanceof Error ? releaseError.message : String(releaseError),
              });
            }
            let sandboxClosed = false;
            await observePrivatePromise(closeSandbox()).then(() => {
              sandboxClosed = true;
            }).catch((cleanupError) => {
              logger.warn("Internal agent runtime sandbox cleanup failed", {
                runId: input.runId,
                agentId: agent.id,
                error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
              });
            });
            // Reader cancellation may detach from a producer still running a tool.
            // Only the original producer's completion plus successful cleanup is positive evidence.
            if (manualPause) {
              recordHostedAgentPauseCleanup(
                manualPause,
                sandboxClosed && readerReachedEof && !abortSignal.aborted,
              );
              if (state.sawTerminalError) {
                invalidateHostedAgentPauseSettlement(
                  manualPause,
                  new Error("Internal agent output failed"),
                );
              }
            }
            if (sandboxClosed && producerCompletion) {
              void observePrivatePromise(producerCompletion).then(async () => {
                recoveryLifetime?.stop();
                if (abortSignal.aborted) {
                  deps.sessionManager.settleCancelledRun(input.runId, abortSignal);
                }
                settledStop();
                managedRecovery?.settle();
                await drainAndCloseProjectWriter();
                if (manualPause) {
                  recordHostedAgentPauseFlush(manualPause, readerReachedEof);
                  await settleHostedAgentPause(manualPause);
                }
              }, async (error) => {
                recoveryLifetime?.stop();
                if (abortSignal.aborted) {
                  deps.sessionManager.settleCancelledRun(input.runId, abortSignal);
                }
                settledStop();
                managedRecovery?.settle();
                await drainAndCloseProjectWriter();
                if (manualPause) invalidateHostedAgentPauseSettlement(manualPause, error);
              }).catch((error) => {
                logger.warn("Internal agent pause settlement failed", {
                  runId: input.runId,
                  error,
                });
              });
            } else if (sandboxClosed) {
              if (readerReachedEof || readerCancellationCompleted) {
                await drainAndCloseProjectWriter();
              }
              // Ordinary overrides can use the stream cancellation contract instead
              // of the optional producer callback. Release capacity only after that
              // cancellation joins; a managed replacement still requires its producer.
              if (
                !managedRecovery && abortSignal.aborted &&
                (readerReachedEof || readerCancellationCompleted)
              ) {
                deps.sessionManager.settleCancelledRun(input.runId, abortSignal);
              }
              settledStop("abandoned");
            }
          }
        },
        buildInternalAgentRunTraceAttributes({
          runInput: input,
          agent,
          deps,
          status: "running",
        }),
      );

      // `withSpan` ends the run span after its callback settles. Keep the
      // response open until that lifecycle has completed so observing EOF also
      // guarantees that the terminal run telemetry is finalized. Cancellation
      // marks the client detached, in which case the stream is already closed
      // by its consumer and must not be closed a second time here.
      if (clientAttached) {
        controller.close();
      }
      logger.debug("Internal agent runtime stream response closed", {
        runId: input.runId,
        threadId: input.threadId,
        agentId: agent.id,
        clientAttached,
      });
    },
    cancel() {
      revokeHostedKnowledge();
      revokePlatformDependencyOwner(input);
      if (manualPause) {
        invalidateHostedAgentPauseSettlement(
          manualPause,
          new Error("Internal agent response canceled"),
        );
      }
      clientAttached = false;
      stopHeartbeat?.();
      stopHeartbeat = undefined;
      const status = deps.sessionManager.getRunStatus(input.runId);
      const shouldCancelActiveRun = status !== null && status !== "waiting";
      if (shouldCancelActiveRun) {
        deps.sessionManager.cancelRun(input.runId, abortSignal);
      }
      logger.info("Internal agent runtime client detached", {
        runId: input.runId,
        threadId: input.threadId,
        agentId: agent.id,
        status,
        cancelledActiveRun: shouldCancelActiveRun,
      });
      return Promise.resolve();
    },
  });

  return new Response(response, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      ...((managedRecovery?.writer || projectWriter)
        ? { "X-Veryfront-Run-Event-Persistence": "runtime-owned-v1" }
        : {}),
      ...(shouldEmitProviderReplayCheckpoints ? { [PROVIDER_REPLAY_PROTOCOL_HEADER]: "1" } : {}),
    },
  });
}
