import {
  type AgentSecurityConfig,
  withCallerStreamMasking,
} from "#veryfront/agent/agent-security-config.ts";
import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import { resolveProviderNativeToolProvider } from "../runtime/provider-native-tool-inventory.ts";
import { isActiveSkillContextId } from "#veryfront/skill/active-skill-context-id.ts";
import { bindHostedToolRunAuthorization } from "./terminal-credential.ts";
import { somePrivateArray } from "#veryfront/security/private-array.ts";
import {
  bindHostedTerminalRun,
  hostedAcceptedChildEvidence,
  hostedInheritedRunAdmitter,
  hostedTerminalCanonicalRunId,
} from "./terminal-credential.ts";
import type {
  ChatRequestContext,
  ChatSystemMessage,
  ChatUiMessage,
} from "#veryfront/chat/types.ts";
import { registerHostedAgentPauseCreationOptions } from "./manual-pause-credential.ts";
import type {
  HistoricalToolInputCompactionDiagnostic,
  HistoricalToolOutputCompactionDiagnostic,
} from "#veryfront/chat/message-prep.ts";
import type { AgentRuntimeMessage } from "../runtime/message-adapter.ts";
import type { StudioMcpTab } from "../project/live-studio-mcp-tools.ts";
import type { ConversationRunEvent } from "../conversation/run-events.ts";
import type {
  HostedChatRuntimeCreationOptions,
  HostedChatRuntimeCreationResult,
  HostedChatRuntimeProjectSteering,
} from "./chat-runtime-contract.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import type { RuntimeObservationCaptureOptIn } from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  type HostedConversationRootRunContext,
  prepareHostedConversationRootRunContext,
  type PrepareHostedConversationRootRunContextInput,
} from "../conversation/root-run-lifecycle.ts";
import {
  prepareAgentRuntimeMessagesFromUiMessages,
  type PrepareAgentRuntimeMessagesFromUiMessagesOptions,
} from "../runtime/message-preparation.ts";
import {
  applyClosedRuntimeToolSelector,
  type RuntimeAgentThinkingConfig,
} from "../runtime/agent-definition.ts";
import type { RuntimeSkillLoaderToolName } from "../runtime/skill-prompt.ts";
import type { AgentConfig } from "../types.ts";
import {
  hasExplicitHostedToolName,
  type ResolvedHostedRuntimeRequestConfig,
  resolveHostedRuntimeRequestConfig,
} from "./runtime-request-config.ts";
import {
  inheritTrustedHostedHistorySourceIdentity,
  inheritTrustedPlatformPolicyMessageMetadata,
  inheritTrustedPlatformPolicyToolResultMetadata,
  isLoadSkillToolName,
  restoreTrustedHostedPlatformPolicyResultsFromServerHistory,
} from "../runtime/skill-policy-enforcement.ts";
import { studioUploadProjectId } from "../runtime/message-file-url-refresh.ts";
import { getRuntimeUploadUrl } from "../runtime/upload-url-client.ts";
import {
  resolveRuntimeSkillSelectorForAgent,
  type RuntimeSkillDefinition,
} from "../runtime/skill-metadata.ts";
import type { ResolvedSkillSelectorPolicy } from "#veryfront/skill/selector.ts";
import {
  applyContextBudget,
  type ContextBudgetDiagnostics,
  type ContextBudgetManagerOptions,
  ContextCompactionError,
} from "./context-budget-manager.ts";
import { findSubmittedFormInputResult } from "./form-input-tool.ts";
import type { ToolExposureCheckpoint } from "../runtime/tool-exposure.ts";
import {
  createProviderReplayCheckpointEvent,
  type ProviderReplayCheckpoint,
} from "#veryfront/agent/runtime/provider-replay.ts";
import {
  createToolExposureCheckpointEvent,
  TOOL_SEARCH_TOOL_NAME,
} from "../runtime/tool-exposure.ts";
import type { ConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import type { HostedHostToolPolicy } from "./chat-runtime-tool-assembly.ts";
import {
  createHostedRunEventWriterCapabilityForRequest,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import { resolveHostedRuntimeSkillLoaderToolName } from "./cloud-runtime-system-messages.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { DURABLE_RUN_EVENT_PERSISTENCE_FAILED } from "#veryfront/errors";

const apply = Reflect.apply;
const arraySome = Array.prototype.some;

/** Host-owned opt-in for new provider replay checkpoint emission. */
export const PROVIDER_REPLAY_CHECKPOINT_EMISSION_ENV =
  "VERYFRONT_ENABLE_PROVIDER_REPLAY_CHECKPOINT_EMISSION";

/** Return whether the trusted host explicitly enabled private replay checkpoint writes. */
export function isProviderReplayCheckpointEmissionEnabled(
  value: string | undefined = getHostEnv(PROVIDER_REPLAY_CHECKPOINT_EMISSION_ENV),
): boolean {
  return value === "1";
}

/** Request payload for normalized hosted chat. */
export type NormalizedHostedChatRequest = {
  effectiveMessages: ChatUiMessage[];
  effectiveValidatedContext: ChatRequestContext;
  parentMessageId: string | undefined;
};

/** Options accepted by prepare hosted chat runtime messages. */
export type PrepareHostedChatRuntimeMessagesOptions =
  & Pick<
    PrepareAgentRuntimeMessagesFromUiMessagesOptions,
    | "fileInputProvider"
    | "emptyConversationPrompt"
    | "providerOwnedToolNames"
    | "abortSignal"
    | "fileContentFetchTimeoutMs"
    | "historicalToolInputRetention"
    | "trustedToolReplayMessageIds"
    | "onUnresolvableAttachment"
  >
  & {
    authToken?: string;
    apiUrl?: string | URL;
    projectId?: string | null;
    providerReplayCheckpointMessageIds?: readonly string[];
    trustedHostedHistoryMessageIds?: readonly string[];
    legacyLoadSkillReplayAllowed?: boolean;
  };

/** Context for hosted chat runtime preparation root run. */
export type HostedChatRuntimePreparationRootRunContext = {
  durableRootRun?: HostedConversationRootRunContext["durableRootRun"];
  effectiveParentRunId?: string;
  effectiveParentMessageId?: string;
  publishParentRunEvents?: (events: ConversationRunEvent[]) => Promise<void>;
  durableRunMirror?: ConversationRunChunkMirror | null;
  privateDurableRunMirror?: ConversationRunChunkMirror | null;
  privateRuntimeObservationWriterCapability?: HostedConversationRootRunContext[
    "privateRuntimeObservationWriterCapability"
  ];
};

/** Public API contract for hosted chat runtime preparation steering. */
export type HostedChatRuntimePreparationSteering = {
  instructions: string;
  skills: RuntimeSkillDefinition[];
};

function mergePreservedSourceMessageIds(
  ...sourceIdGroups: Array<readonly string[] | undefined>
): readonly string[] | undefined {
  if (sourceIdGroups.every((ids) => ids === undefined)) {
    return undefined;
  }
  return [...new Set(sourceIdGroups.flatMap((ids) => ids ?? []))];
}

/** Input payload for hosted chat runtime instructions. */
export type HostedChatRuntimeInstructionsInput<TRuntimeAgentDefinition> = {
  agentConfig: TRuntimeAgentDefinition;
  projectId: string | null;
  branchId?: string | null;
  environmentContext?: string;
  instructions: string;
  skills: RuntimeSkillDefinition[];
  availableToolNames?: readonly string[];
  skillLoaderToolName?: RuntimeSkillLoaderToolName;
};

/** Input payload for hosted chat runtime creation preparation. */
export type HostedChatRuntimeCreationPreparationInput<TRuntimeAgentDefinition> = {
  request: ParsedHostedChatRequest;
  agentConfig: TRuntimeAgentDefinition & {
    id: string;
    model?: string;
    thinking?: RuntimeAgentThinkingConfig;
    maxSteps?: number;
    allowedRemoteTools?: unknown;
    providerTools?: string[];
    tools?: boolean | string[];
    deniedTools?: string[];
    skills?: import("#veryfront/skill/selector.ts").SkillSelector;
    toolLoading?: AgentConfig["toolLoading"];
    bootstrapTools?: RuntimeAgentConfig["bootstrapTools"];
    optionalBootstrapTools?: RuntimeAgentConfig["optionalBootstrapTools"];
    bootstrapSkill?: RuntimeAgentConfig["bootstrapSkill"];
    maxStepOutputTokens?: number;
    toolResultContext?: AgentConfig["toolResultContext"];
    knowledge?: AgentConfig["knowledge"];
    knowledgeSearchFirst?: AgentConfig["knowledgeSearchFirst"];
    security?: AgentSecurityConfig;
    /** Checked in full when the runtime is built, as a rule from the agent file is. */
    toolApproval?: unknown;
  };
  projectId: string | null;
  authToken: string;
  conversationId?: string;
  branchId?: string | null;
  runtimeTargetKind?: ChatRequestContext["runtimeTargetKind"];
  runtimeTargetEnvironmentId?: string | null;
  environmentContext?: string;
  /** The workspace tabs the request was sent from; forwarded to Studio MCP, never to the prompt. */
  studioTabs?: readonly StudioMcpTab[];
  rootRunContext?: HostedChatRuntimePreparationRootRunContext;
  /** Trusted checkpoint resolved after hosted service authentication. */
  serverResolvedToolExposureCheckpoint?: ToolExposureCheckpoint;
  /** Verified provider replay state resolved by the authenticated server. */
  serverResolvedProviderReplayCheckpoints?: readonly ProviderReplayCheckpoint[];
  /** Deployment-owned emission decision snapshotted before request-scoped environment setup. */
  providerReplayCheckpointEmissionEnabled?: boolean;
  /** Verified integration tool grant for this run, resolved by the control plane. */
  serverResolvedIntegrationToolNames?: readonly string[];
  /** Host-owned default-off opt-in for exact model-call capture. */
  runtimeObservationCaptureOptIn?: RuntimeObservationCaptureOptIn;
  /** Service-owned authorization ceiling for Framework host tools. */
  hostToolPolicy?: HostedHostToolPolicy;
  resolveModelId: (modelId: string | undefined) => string | undefined;
  resolveModelThinking?: (
    modelId: string | undefined,
  ) => RuntimeAgentThinkingConfig | undefined;
  fetchSteering: (input: {
    projectId: string | null;
    authToken: string;
    branchId?: string | null;
  }) => Promise<HostedChatRuntimePreparationSteering>;
  buildInstructions: (
    input: HostedChatRuntimeInstructionsInput<TRuntimeAgentDefinition>,
  ) => string | ChatSystemMessage[];
};

/** Result returned from hosted chat runtime creation preparation. */
export type HostedChatRuntimeCreationPreparationResult<TRuntimeAgentDefinition> = {
  creationOptions: HostedChatRuntimeCreationOptions<
    TRuntimeAgentDefinition,
    RuntimeAgentThinkingConfig
  >;
  steering: HostedChatRuntimePreparationSteering & {
    agentInstructions: string | ChatSystemMessage[];
  };
  runtimeConfig: ResolvedHostedRuntimeRequestConfig;
};

function getProviderOwnedToolNames(input: {
  agentConfig: { providerTools?: unknown };
  runtimeConfig: ResolvedHostedRuntimeRequestConfig;
}): string[] {
  const configured = Array.isArray(input.agentConfig.providerTools)
    ? input.agentConfig.providerTools.filter((toolName): toolName is string =>
      typeof toolName === "string" && toolName.length > 0
    )
    : [];
  return [...new Set([...configured, ...input.runtimeConfig.requestedAllowedProviderTools])];
}

async function flushRequiredContextCompactionEvent(
  rootRunContext: HostedConversationRootRunContext,
  eventPayload: ConversationRunEvent,
): Promise<void> {
  if (!rootRunContext.durableRunMirror) {
    throw new ContextCompactionError(
      "Context compaction produced an event but no durable run mirror is available",
    );
  }

  await rootRunContext.durableRunMirror.appendEvents([eventPayload]);
  const snapshot = await rootRunContext.durableRunMirror.flush();
  if (snapshot.disabled || snapshot.pendingEventCount > 0 || snapshot.inFlight) {
    rootRunContext.durableRunMirror.dispose();
    throw new ContextCompactionError(
      "Context compaction event was not durably persisted before model execution",
    );
  }
}

function createDurablePrivateCheckpointPersister<T>(input: {
  rootRunContext: HostedChatRuntimePreparationRootRunContext | undefined;
  createEvent: (checkpoint: T) => ConversationRunEvent;
  missingWriterMessage: string;
  incompleteFlushMessage: string;
}): ((checkpoint: T) => Promise<void>) | undefined {
  const privateDurableRunMirror = input.rootRunContext?.privateDurableRunMirror;
  if (input.rootRunContext?.durableRootRun && !privateDurableRunMirror) {
    return async () => {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: input.missingWriterMessage,
      });
    };
  }
  if (!privateDurableRunMirror) return undefined;
  return async (checkpoint) => {
    await privateDurableRunMirror.appendEvents([input.createEvent(checkpoint)]);
    const snapshot = await privateDurableRunMirror.flush();
    if (snapshot.disabled || snapshot.pendingEventCount > 0 || snapshot.inFlight) {
      privateDurableRunMirror.dispose();
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: input.incompleteFlushMessage,
      });
    }
  };
}

function createDurableToolExposureCheckpointPersister(
  rootRunContext: HostedChatRuntimePreparationRootRunContext | undefined,
): ((checkpoint: ToolExposureCheckpoint) => Promise<void>) | undefined {
  return createDurablePrivateCheckpointPersister({
    rootRunContext,
    createEvent: createToolExposureCheckpointEvent,
    missingWriterMessage:
      "A trusted run-event append token is required to persist a private tool exposure checkpoint",
    incompleteFlushMessage:
      "Tool exposure checkpoint was not durably persisted before model execution",
  });
}

function createDurableProviderReplayCheckpointPersister(
  rootRunContext: HostedChatRuntimePreparationRootRunContext | undefined,
): ((checkpoint: ProviderReplayCheckpoint) => Promise<void>) | undefined {
  return createDurablePrivateCheckpointPersister({
    rootRunContext,
    createEvent: createProviderReplayCheckpointEvent,
    missingWriterMessage:
      "A trusted run-event append token is required to persist a private provider replay checkpoint",
    incompleteFlushMessage:
      "Provider replay checkpoint was not durably persisted before continuation",
  });
}

/** Resolve private provider replay bindings without exposing the host gate to requests. */
export function createProviderReplayCheckpointCreationOptions(
  rootRunContext: HostedChatRuntimePreparationRootRunContext | undefined,
  enabled = isProviderReplayCheckpointEmissionEnabled(),
  existingCheckpoints: readonly ProviderReplayCheckpoint[] = [],
): {
  providerReplayCheckpointMessageId?: string;
  persistProviderReplayCheckpoint?: (
    checkpoint: ProviderReplayCheckpoint,
  ) => void | Promise<void>;
  requireProviderReplayCheckpointPersistence?: true;
} {
  if (!rootRunContext?.durableRootRun) return {};
  const messageId = rootRunContext.durableRootRun.messageId;
  const mustContinueExistingCheckpoint = existingCheckpoints.some((checkpoint) =>
    checkpoint.messageId === messageId
  );
  if (!enabled && !mustContinueExistingCheckpoint) return {};
  return {
    providerReplayCheckpointMessageId: messageId,
    persistProviderReplayCheckpoint: createDurableProviderReplayCheckpointPersister(
      rootRunContext,
    ),
    requireProviderReplayCheckpointPersistence: true,
  };
}

/** Options accepted by hosted chat execution preparation root run. */
export type HostedChatExecutionPreparationRootRunOptions = Pick<
  PrepareHostedConversationRootRunContextInput,
  | "implementationKind"
  | "persistLatestUserMessageOperation"
  | "missingUserMessageErrorMessage"
  | "onPersistLatestUserMessageFailure"
  | "instrumentation"
>;

/** Public API contract for hosted chat context budget logging. */
export type HostedChatContextBudgetLogger = {
  debug?: (message: string, metadata?: Record<string, unknown>) => void;
  warn?: (message: string, metadata?: Record<string, unknown>) => void;
  error?: (message: string, metadata?: Record<string, unknown>) => void;
};

/** Options accepted by hosted chat context budget management. */
export type HostedChatContextBudgetOptions = ContextBudgetManagerOptions & {
  logger?: HostedChatContextBudgetLogger;
};

/** Input payload for hosted chat execution preparation. */
export type HostedChatExecutionPreparationInput<
  TRuntimeAgentDefinition extends {
    id: string;
    model?: string;
    thinking?: RuntimeAgentThinkingConfig;
    maxSteps?: number;
    allowedRemoteTools?: unknown;
    providerTools?: string[];
    tools?: boolean | string[];
    deniedTools?: string[];
  },
  TRuntimeResult extends HostedChatRuntimeCreationResult,
> = {
  request: ParsedHostedChatRequest;
  agentConfig: TRuntimeAgentDefinition;
  apiUrl: string | URL;
  abortSignal: AbortSignal;
  rootRun?: HostedChatExecutionPreparationRootRunOptions;
  resolveModelId: (modelId: string | undefined) => string | undefined;
  resolveModelThinking?: (
    modelId: string | undefined,
  ) => RuntimeAgentThinkingConfig | undefined;
  fetchSteering: (input: {
    projectId: string | null;
    authToken: string;
    branchId?: string | null;
  }) => Promise<HostedChatRuntimePreparationSteering>;
  buildInstructions: (
    input: HostedChatRuntimeInstructionsInput<TRuntimeAgentDefinition>,
  ) => string | ChatSystemMessage[];
  createRuntime: (
    options: HostedChatRuntimeCreationOptions<
      TRuntimeAgentDefinition,
      RuntimeAgentThinkingConfig
    >,
  ) => Promise<TRuntimeResult>;
  contextBudget?: HostedChatContextBudgetOptions;
  /** Trusted checkpoint resolved by the authenticated hosted service. */
  serverResolvedToolExposureCheckpoint?: ToolExposureCheckpoint;
  /** Verified provider replay state resolved by the authenticated server. */
  serverResolvedProviderReplayCheckpoints?: readonly ProviderReplayCheckpoint[];
  /** Deployment-owned emission decision snapshotted before request-scoped environment setup. */
  providerReplayCheckpointEmissionEnabled?: boolean;
  /** Verified integration tool grant for this run, resolved by the control plane. */
  serverResolvedIntegrationToolNames?: readonly string[];
  /** Host-owned default-off opt-in for exact model-call capture. */
  runtimeObservationCaptureOptIn?: RuntimeObservationCaptureOptIn;
  /** Service-owned authorization ceiling for Framework host tools. */
  hostToolPolicy?: HostedHostToolPolicy;
  /** True only when the legacy form_input spelling still maps to the platform form. */
  legacyFormInputReplayAllowed?: boolean;
  /** True only when the legacy load_skill spelling still maps to the platform loader. */
  legacyLoadSkillReplayAllowed?: boolean;
};

/** Result returned from hosted chat execution preparation. */
export type HostedChatExecutionPreparationResult<
  TRuntimeAgentDefinition,
  TRuntimeResult extends HostedChatRuntimeCreationResult,
> = NormalizedHostedChatRequest & {
  rootRunContext: HostedConversationRootRunContext;
  runtime: TRuntimeResult;
  finalMessages: AgentRuntimeMessage[];
  contextBudgetDiagnostics?: ContextBudgetDiagnostics;
  historicalToolInputCompactions?: HistoricalToolInputCompactionDiagnostic[];
  historicalToolOutputCompactions?: HistoricalToolOutputCompactionDiagnostic[];
  steering: HostedChatRuntimeCreationPreparationResult<
    TRuntimeAgentDefinition
  >["steering"];
  runtimeConfig: ResolvedHostedRuntimeRequestConfig;
};

/** Request payload for normalize parsed hosted chat. */
export function normalizeParsedHostedChatRequest(
  request: ParsedHostedChatRequest,
): NormalizedHostedChatRequest {
  const effectiveMessages = request.messages;
  const validatedContext = request.validatedContext;
  const conversationId = validatedContext.conversationId ?? request.conversationId;
  const effectiveValidatedContext: ChatRequestContext = {
    ...validatedContext,
    projectId: validatedContext.projectId ?? request.projectId,
    branchId: validatedContext.branchId ?? null,
    ...(conversationId ? { conversationId } : {}),
  };

  return {
    effectiveMessages,
    effectiveValidatedContext,
    parentMessageId: effectiveMessages.findLast((message) => message.role === "user")?.id,
  };
}

function buildHostedChatRuntimeProjectSteering<TRuntimeAgentDefinition>(input: {
  agentConfig: TRuntimeAgentDefinition;
  skillSelectorPolicy: ResolvedSkillSelectorPolicy;
  environmentContext?: string;
  instructions: string;
  skills: RuntimeSkillDefinition[];
}): HostedChatRuntimeProjectSteering<TRuntimeAgentDefinition> {
  return {
    agent: input.agentConfig,
    skillSelectorPolicy: input.skillSelectorPolicy,
    ...(input.environmentContext ? { environmentContext: input.environmentContext } : {}),
    ...(input.instructions ? { initialProjectInstructions: input.instructions } : {}),
    ...(input.skills.length > 0 ? { initialSkills: input.skills } : {}),
  };
}

function resolveInitialModelVisibleToolNames(input: {
  agentConfig: Pick<HostedChatRuntimeCreationPreparationInput<unknown>["agentConfig"], "tools">;
  runtimeConfig: ResolvedHostedRuntimeRequestConfig;
  selectedSkills: readonly RuntimeSkillDefinition[];
  hostToolPolicy?: HostedHostToolPolicy;
}): string[] {
  const hostAllow = input.hostToolPolicy === undefined
    ? undefined
    : new Set(input.hostToolPolicy.allow);
  const deniedToolNames = new Set(input.runtimeConfig.deniedToolNames ?? []);
  const isHostAllowed = (toolName: string): boolean =>
    (hostAllow === undefined || hostAllow.has(toolName)) && !deniedToolNames.has(toolName);
  const isPlatformPairDenied = (legacyToolName: string): boolean => {
    const pair = [legacyToolName, `veryfront__${legacyToolName}`];
    return somePrivateArray(pair, (name) => deniedToolNames.has(name)) &&
      !somePrivateArray(pair, (name) =>
        hasExplicitHostedToolName(input.agentConfig, name) &&
        hasExplicitHostedToolName({ tools: input.runtimeConfig.requestedAllowedTools }, name) &&
        !deniedToolNames.has(name));
  };
  const visibleLoadSkillToolNames = isPlatformPairDenied("load_skill")
    ? []
    : ["veryfront__load_skill", "load_skill"].filter(isHostAllowed).slice(0, 1);
  const visibleFormInputToolNames = isPlatformPairDenied("form_input")
    ? []
    : ["form_input", "veryfront__form_input"].filter(isHostAllowed);
  const requestedLoadSkillToolNames = input.runtimeConfig.requestedAllowedTools?.filter(
    isLoadSkillToolName,
  ) ?? [];

  if (input.runtimeConfig.requestedAllowedTools === undefined) {
    return [
      ...visibleFormInputToolNames,
      ...(input.selectedSkills.length > 0 ? visibleLoadSkillToolNames : []),
      ...(isHostAllowed(TOOL_SEARCH_TOOL_NAME) ? [TOOL_SEARCH_TOOL_NAME] : []),
    ].sort(compareStrings);
  }

  const selectedLoadSkillToolName = visibleLoadSkillToolNames[0];
  const shouldNormalizeLoadSkillAlias = input.selectedSkills.length > 0 &&
    selectedLoadSkillToolName !== undefined && requestedLoadSkillToolNames.length > 1;
  const visibleToolNames = new Set(
    input.runtimeConfig.requestedAllowedTools.filter((toolName) =>
      isHostAllowed(toolName) &&
      (!shouldNormalizeLoadSkillAlias || !isLoadSkillToolName(toolName) ||
        toolName === selectedLoadSkillToolName)
    ),
  );
  if (
    input.selectedSkills.length > 0 &&
    visibleLoadSkillToolNames.length > 0 &&
    (visibleToolNames.size > 0 || input.runtimeConfig.includeRuntimeEssentialToolsWhenEmpty) &&
    !somePrivateArray([...visibleToolNames], isLoadSkillToolName)
  ) {
    for (const toolName of visibleLoadSkillToolNames) {
      visibleToolNames.add(toolName);
    }
  }
  return [...visibleToolNames].sort(compareStrings);
}

/** Options accepted by prepare hosted chat runtime creation. */
export async function prepareHostedChatRuntimeCreationOptions<
  TRuntimeAgentDefinition,
>(
  input: HostedChatRuntimeCreationPreparationInput<TRuntimeAgentDefinition>,
): Promise<HostedChatRuntimeCreationPreparationResult<TRuntimeAgentDefinition>> {
  // The closed selector must survive runtime construction: strip every field
  // that would otherwise reintroduce a callable helper or tool source.
  input = { ...input, agentConfig: applyClosedRuntimeToolSelector(input.agentConfig) };
  const steering = await input.fetchSteering({
    projectId: input.projectId,
    authToken: input.authToken,
    branchId: input.branchId,
  });
  const skillSelectorSnapshot = resolveRuntimeSkillSelectorForAgent({
    skills: steering.skills,
    agentId: input.agentConfig.id,
    selector: input.agentConfig.skills === false ? [] : input.agentConfig.skills,
  });
  const selectedSkills = skillSelectorSnapshot.definitions;
  const runtimeConfig = resolveHostedRuntimeRequestConfig({
    request: input.request,
    agentConfig: input.agentConfig,
    resolveModelId: input.resolveModelId,
    resolveModelThinking: input.resolveModelThinking,
  });
  const initialModelVisibleToolNames = resolveInitialModelVisibleToolNames({
    agentConfig: input.agentConfig,
    runtimeConfig,
    selectedSkills,
    hostToolPolicy: input.hostToolPolicy,
  });
  const promptSkills = apply(arraySome, initialModelVisibleToolNames, [isLoadSkillToolName])
    ? selectedSkills
    : [];
  const agentInstructions = input.buildInstructions({
    agentConfig: input.agentConfig,
    projectId: input.projectId,
    branchId: input.branchId,
    environmentContext: input.environmentContext,
    instructions: steering.instructions,
    skills: promptSkills,
    availableToolNames: initialModelVisibleToolNames,
    skillLoaderToolName: resolveHostedRuntimeSkillLoaderToolName(initialModelVisibleToolNames),
  });
  const security = withCallerStreamMasking(
    input.agentConfig.security,
    runtimeConfig.effectiveRuntimeOverrides?.filterStreamedPII === true
      ? { output: { filterStreamedPII: true } }
      : undefined,
  );
  function createModelOptions() {
    return {
      ...(runtimeConfig.requestedModel ? { model: runtimeConfig.requestedModel } : {}),
      ...(runtimeConfig.requestedThinking ? { thinking: runtimeConfig.requestedThinking } : {}),
      ...(runtimeConfig.requestedTemperature !== undefined
        ? { temperature: runtimeConfig.requestedTemperature }
        : {}),
      ...(runtimeConfig.requestedParallelToolCalls === undefined
        ? {}
        : { parallelToolCalls: runtimeConfig.requestedParallelToolCalls }),
      ...(runtimeConfig.requestedMaxSteps !== undefined
        ? { maxSteps: runtimeConfig.requestedMaxSteps }
        : {}),
      ...(runtimeConfig.requestedMaxOutputTokens !== undefined
        ? { maxOutputTokens: runtimeConfig.requestedMaxOutputTokens }
        : {}),
      ...(runtimeConfig.requestedAllowedTools !== undefined
        ? { allowedTools: runtimeConfig.requestedAllowedTools }
        : {}),
      ...(runtimeConfig.deniedToolNames !== undefined
        ? { deniedTools: runtimeConfig.deniedToolNames }
        : {}),
    };
  }

  function createAgentToolOptions() {
    return {
      ...(input.agentConfig.maxStepOutputTokens === undefined
        ? {}
        : { maxStepOutputTokens: input.agentConfig.maxStepOutputTokens }),
      ...(input.agentConfig.toolLoading !== undefined
        ? { toolLoading: input.agentConfig.toolLoading }
        : {}),
      ...(input.agentConfig.bootstrapTools !== undefined
        ? { bootstrapTools: input.agentConfig.bootstrapTools }
        : {}),
      ...(input.agentConfig.optionalBootstrapTools !== undefined
        ? { optionalBootstrapTools: input.agentConfig.optionalBootstrapTools }
        : {}),
      ...(input.agentConfig.bootstrapSkill !== undefined
        ? { bootstrapSkill: input.agentConfig.bootstrapSkill }
        : {}),
      ...(input.agentConfig.toolResultContext !== undefined
        ? { toolResultContext: input.agentConfig.toolResultContext }
        : {}),
      ...(input.agentConfig.knowledge !== undefined
        ? { knowledge: input.agentConfig.knowledge }
        : {}),
      ...(input.agentConfig.knowledgeSearchFirst !== undefined
        ? { knowledgeSearchFirst: input.agentConfig.knowledgeSearchFirst }
        : {}),
      ...(security === undefined ? {} : { security }),
      ...(input.agentConfig.toolApproval !== undefined
        ? { toolApproval: input.agentConfig.toolApproval as AgentConfig["toolApproval"] }
        : {}),
    };
  }

  function createReplayAndRunOptions() {
    return {
      ...(input.serverResolvedToolExposureCheckpoint
        ? { serverResolvedToolExposureCheckpoint: input.serverResolvedToolExposureCheckpoint }
        : {}),
      ...(input.serverResolvedProviderReplayCheckpoints?.length
        ? {
          serverResolvedProviderReplayCheckpoints: input.serverResolvedProviderReplayCheckpoints,
        }
        : {}),
      ...(input.request.serverResolvedResumeToolCall
        ? { serverResolvedResumeToolCall: input.request.serverResolvedResumeToolCall }
        : {}),
      ...(input.serverResolvedIntegrationToolNames?.length
        ? { serverResolvedIntegrationToolNames: input.serverResolvedIntegrationToolNames }
        : {}),
      ...(input.request.allowDelegation !== undefined
        ? { allowDelegation: input.request.allowDelegation }
        : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      // Only a request that carried a tab strip says where the user is: an absent list must stay
      // absent, so `studio_current_location` answers "I do not know" instead of guessing.
      ...(input.studioTabs?.length ? { studioTabs: input.studioTabs } : {}),
      ...(input.rootRunContext?.durableRootRun?.runId
        ? { runId: input.rootRunContext.durableRootRun.runId }
        : {}),
    };
  }

  return {
    creationOptions: {
      projectId: input.projectId,
      ...(input.request.projectSlug ? { projectSlug: input.request.projectSlug } : {}),
      authToken: input.authToken,
      instructions: agentInstructions,
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.runtimeTargetKind !== undefined
        ? { runtimeTargetKind: input.runtimeTargetKind }
        : {}),
      ...(input.runtimeTargetEnvironmentId !== undefined
        ? { runtimeTargetEnvironmentId: input.runtimeTargetEnvironmentId }
        : {}),
      ...createModelOptions(),
      ...createAgentToolOptions(),
      allowedProviderTools: runtimeConfig.requestedAllowedProviderTools,
      includeRuntimeEssentialToolsWhenEmpty: runtimeConfig.includeRuntimeEssentialToolsWhenEmpty,
      ...(input.agentConfig.tools === false ? { closedToolSelector: true } : {}),
      ...createReplayAndRunOptions(),
      agentId: input.agentConfig.id,
      ...(input.rootRunContext?.effectiveParentRunId
        ? { parentRunId: input.rootRunContext.effectiveParentRunId }
        : {}),
      ...(input.rootRunContext?.effectiveParentMessageId
        ? { parentMessageId: input.rootRunContext.effectiveParentMessageId }
        : {}),
      availableSkillIds: skillSelectorSnapshot.allowedSkillIds,
      skillSelectorPolicy: skillSelectorSnapshot.policy,
      ...(Object.keys(skillSelectorSnapshot.skillSourcePaths).length > 0
        ? {
          skillSourcePaths: skillSelectorSnapshot.skillSourcePaths,
        }
        : {}),
      ...(input.rootRunContext?.publishParentRunEvents
        ? { publishParentRunEvents: input.rootRunContext.publishParentRunEvents }
        : {}),
      ...(input.rootRunContext?.durableRootRun
        ? {
          persistToolExposureCheckpoint: createDurableToolExposureCheckpointPersister(
            input.rootRunContext,
          ),
          ...(input.rootRunContext.privateDurableRunMirror
            ? { requireToolExposureCheckpointPersistence: true as const }
            : {}),
        }
        : {}),
      ...createProviderReplayCheckpointCreationOptions(
        input.rootRunContext,
        input.providerReplayCheckpointEmissionEnabled ??
          isProviderReplayCheckpointEmissionEnabled(),
        input.serverResolvedProviderReplayCheckpoints,
      ),
      ...(input.rootRunContext?.privateRuntimeObservationWriterCapability
        ? {
          runtimeObservationWriterCapability:
            input.rootRunContext.privateRuntimeObservationWriterCapability,
        }
        : {}),
      clientProfile: runtimeConfig.clientProfile,
      liveProjectSteering: buildHostedChatRuntimeProjectSteering({
        agentConfig: input.agentConfig,
        skillSelectorPolicy: skillSelectorSnapshot.policy,
        environmentContext: input.environmentContext,
        instructions: steering.instructions,
        skills: selectedSkills,
      }),
    },
    steering: {
      ...steering,
      skills: selectedSkills,
      agentInstructions,
    },
    runtimeConfig,
  };
}

/** Prepare hosted chat execution. */
export async function prepareHostedChatExecution<
  TRuntimeAgentDefinition extends {
    id: string;
    model?: string;
    thinking?: RuntimeAgentThinkingConfig;
    maxSteps?: number;
    allowedRemoteTools?: unknown;
    providerTools?: string[];
    tools?: boolean | string[];
    deniedTools?: string[];
    toolLoading?: AgentConfig["toolLoading"];
    bootstrapTools?: RuntimeAgentConfig["bootstrapTools"];
    optionalBootstrapTools?: RuntimeAgentConfig["optionalBootstrapTools"];
    bootstrapSkill?: RuntimeAgentConfig["bootstrapSkill"];
    maxStepOutputTokens?: number;
    toolResultContext?: AgentConfig["toolResultContext"];
    knowledge?: AgentConfig["knowledge"];
    knowledgeSearchFirst?: AgentConfig["knowledgeSearchFirst"];
    security?: AgentSecurityConfig;
    /** Checked in full when the runtime is built, as a rule from the agent file is. */
    toolApproval?: unknown;
  },
  TRuntimeResult extends HostedChatRuntimeCreationResult,
>(
  input: HostedChatExecutionPreparationInput<
    TRuntimeAgentDefinition,
    TRuntimeResult
  >,
): Promise<
  HostedChatExecutionPreparationResult<TRuntimeAgentDefinition, TRuntimeResult>
> {
  function assertDurableRunAdmission() {
    if (input.request.conversationId && !input.request.durableRootRun) {
      throw new Error("Hosted conversation execution requires an API-admitted durable root run");
    }
    if (input.request.durableRootRun && !hostedTerminalCanonicalRunId(input.request)) {
      throw new Error("Current run terminal authority is required");
    }
  }
  assertDurableRunAdmission();
  const normalized = normalizeParsedHostedChatRequest(input.request);
  const rootRunEventWriterCapability = input.request.durableRootRun
    ? createHostedRunEventWriterCapabilityForRequest(input.request, {
      apiUrl: input.apiUrl.toString(),
      runId: input.request.durableRootRun.runId,
      canonicalRunId: hostedTerminalCanonicalRunId(input.request),
      acceptedChildEvidence: (projectId, signal) =>
        hostedAcceptedChildEvidence(input.request, projectId, signal, {
          apiUrl: input.apiUrl.toString(),
        }),
      inheritedAdmitter: hostedInheritedRunAdmitter(input.request, {
        apiUrl: input.apiUrl.toString(),
      }),
    })
    : undefined;
  const rootRunContext = await runWithHostedRunEventWriterCapability(
    rootRunEventWriterCapability,
    () =>
      prepareHostedConversationRootRunContext({
        authToken: input.request.authToken,
        apiUrl: input.apiUrl.toString(),
        conversationId: input.request.conversationId,
        projectId: input.request.projectId,
        branchId: normalized.effectiveValidatedContext.branchId,
        agentId: input.agentConfig.id,
        messages: normalized.effectiveMessages,
        parentRunId: input.request.parentRunId,
        parentMessageId: normalized.parentMessageId,
        providedRun: input.request.durableRootRun,
        persistLatestUserMessageBeforeRun: input.request.persistLatestUserMessageBeforeDurableRun,
        ...(input.runtimeObservationCaptureOptIn
          ? { runtimeObservationCaptureOptIn: input.runtimeObservationCaptureOptIn }
          : {}),
        ...input.rootRun,
      }, { abortSignal: input.abortSignal }),
  );
  bindHostedTerminalRun(input.request, rootRunContext.durableRootRun, {
    apiUrl: input.apiUrl.toString(),
  });
  const runtimePreparation = await prepareHostedChatRuntimeCreationOptions({
    request: input.request,
    agentConfig: input.agentConfig,
    projectId: input.request.projectId,
    authToken: input.request.authToken,
    conversationId: input.request.conversationId,
    branchId: normalized.effectiveValidatedContext.branchId,
    runtimeTargetKind: normalized.effectiveValidatedContext.runtimeTargetKind,
    runtimeTargetEnvironmentId: normalized.effectiveValidatedContext.runtimeTargetEnvironmentId,
    environmentContext: normalized.effectiveValidatedContext.environmentContext,
    ...(normalized.effectiveValidatedContext.tabs
      ? { studioTabs: normalized.effectiveValidatedContext.tabs }
      : {}),
    rootRunContext,
    resolveModelId: input.resolveModelId,
    resolveModelThinking: input.resolveModelThinking,
    fetchSteering: input.fetchSteering,
    buildInstructions: input.buildInstructions,
    serverResolvedToolExposureCheckpoint: input.serverResolvedToolExposureCheckpoint,
    serverResolvedProviderReplayCheckpoints: input.serverResolvedProviderReplayCheckpoints,
    providerReplayCheckpointEmissionEnabled: input.providerReplayCheckpointEmissionEnabled,
    serverResolvedIntegrationToolNames: input.serverResolvedIntegrationToolNames,
    hostToolPolicy: input.hostToolPolicy,
  });
  const submittedFormInputResult = findSubmittedFormInputResult(normalized.effectiveMessages, {
    legacyFormInputReplayAllowed: input.legacyFormInputReplayAllowed,
    trustedHostedHistoryMessageIds: input.request.serverResolvedTrustedHostedHistoryMessageIds,
  });
  const historicalToolInputCompactions: HistoricalToolInputCompactionDiagnostic[] = [];
  const historicalToolOutputCompactions: HistoricalToolOutputCompactionDiagnostic[] = [];
  const providerReplayCheckpointMessageIds = input.serverResolvedProviderReplayCheckpoints?.map(
    (checkpoint) => checkpoint.messageId,
  );
  const preparedMessages = await prepareHostedChatRuntimeMessages(
    normalized.effectiveMessages,
    {
      authToken: input.request.authToken,
      apiUrl: input.apiUrl,
      projectId: input.request.projectId,
      fileInputProvider: resolveProviderNativeToolProvider({
        model: runtimePreparation.runtimeConfig.requestedModel ?? input.agentConfig.model,
      }),
      providerOwnedToolNames: getProviderOwnedToolNames({
        agentConfig: input.agentConfig,
        runtimeConfig: runtimePreparation.runtimeConfig,
      }),
      abortSignal: input.abortSignal,
      providerReplayCheckpointMessageIds,
      trustedHostedHistoryMessageIds: input.request.serverResolvedTrustedHostedHistoryMessageIds,
      trustedToolReplayMessageIds: input.request.serverEnvelopeVerified === true
        ? normalized.effectiveMessages.map((message) => message.id)
        : undefined,
      legacyLoadSkillReplayAllowed: input.legacyLoadSkillReplayAllowed,
      historicalToolInputRetention: {
        diagnostics: historicalToolInputCompactions,
        outputDiagnostics: historicalToolOutputCompactions,
      },
      onUnresolvableAttachment: ({ uploadId, error }) => {
        // Deliberately narrow: the filename is user-controlled, and a provider
        // error message can carry the response body, so neither is logged. The
        // uploadId identifies the file for anyone investigating, and the error
        // class separates a permission failure from a network one.
        input.contextBudget?.logger?.warn?.(
          "Hosted chat attachment unreadable; continuing without it",
          {
            uploadId,
            projectId: input.request.projectId,
            errorKind: error instanceof Error ? error.name : typeof error,
          },
        );
      },
    },
  );
  const finalMessages = preparedMessages;
  if (historicalToolInputCompactions.length > 0) {
    input.contextBudget?.logger?.debug?.("Hosted chat historical tool inputs compacted", {
      toolInputCompactions: historicalToolInputCompactions,
    });
  }
  if (historicalToolOutputCompactions.length > 0) {
    input.contextBudget?.logger?.debug?.("Hosted chat historical tool outputs compacted", {
      toolOutputCompactions: historicalToolOutputCompactions,
    });
  }
  let budgetedContext: Awaited<ReturnType<typeof applyContextBudget>> | undefined;
  if (input.contextBudget) {
    try {
      budgetedContext = await applyContextBudget(finalMessages, {
        ...input.contextBudget,
        atomicMessageIds: [
          ...new Set([
            ...(input.contextBudget.atomicMessageIds ?? []),
            ...(providerReplayCheckpointMessageIds ?? []),
          ]),
        ],
      });
    } catch (error) {
      input.contextBudget.logger?.error?.("Hosted chat context compaction failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  if (budgetedContext?.droppedActiveSkill) {
    historicalToolOutputCompactions.push(budgetedContext.droppedActiveSkill);
    input.contextBudget?.logger?.debug?.("Hosted chat active skill dropped by compaction", {
      toolOutputCompactions: [budgetedContext.droppedActiveSkill],
    });
  }
  if (budgetedContext?.eventPayload) {
    input.contextBudget?.logger?.debug?.("Hosted chat context compacted", {
      ...budgetedContext.diagnostics,
      firstKeptEntryId: budgetedContext.eventPayload.firstKeptEntryId,
    });
    await flushRequiredContextCompactionEvent(rootRunContext, budgetedContext.eventPayload);
  } else if (budgetedContext) {
    input.contextBudget?.logger?.debug?.("Hosted chat context compaction skipped", {
      ...budgetedContext.diagnostics,
    });
  }
  const creationOptions = {
    ...runtimePreparation.creationOptions,
    ...(input.request.serverResolvedRootRunId
      ? { rootRunId: input.request.serverResolvedRootRunId }
      : {}),
    ...(input.request.serverResolvedTaskInput
      ? {
        taskInput: input.request.serverResolvedTaskInput,
        rootRunId: input.request.serverResolvedTaskInput.rootRunId,
      }
      : {}),
    ...(submittedFormInputResult ? { submittedFormInputResult } : {}),
  };
  bindHostedToolRunAuthorization(creationOptions, input.request);
  registerHostedAgentPauseCreationOptions(
    creationOptions,
    input.request,
    rootRunContext,
  );
  const runtime = await runWithHostedRunEventWriterCapability(
    rootRunEventWriterCapability,
    () => input.createRuntime(creationOptions),
  );

  return {
    ...normalized,
    rootRunContext,
    runtime,
    finalMessages: budgetedContext?.messages ?? finalMessages,
    contextBudgetDiagnostics: budgetedContext?.diagnostics,
    ...(historicalToolInputCompactions.length > 0 ? { historicalToolInputCompactions } : {}),
    ...(historicalToolOutputCompactions.length > 0 ? { historicalToolOutputCompactions } : {}),
    steering: runtimePreparation.steering,
    runtimeConfig: runtimePreparation.runtimeConfig,
  };
}

export function restoreTrustedHostedPolicyMetadataFromUiMessages(
  runtimeMessages: readonly AgentRuntimeMessage[],
  sourceMessages: readonly ChatUiMessage[],
  trustedSourceMessageIds: readonly string[] | undefined,
): AgentRuntimeMessage[] {
  if (!trustedSourceMessageIds || trustedSourceMessageIds.length === 0) {
    return [...runtimeMessages];
  }
  function collectTrustedSourceMessages(ids: readonly string[]) {
    const trustedSourceIds = createPrivateMap<string, true>();
    for (let index = 0; index < ids.length; index++) {
      if (!Object.hasOwn(ids, index)) continue;
      const messageId = ids[index];
      if (typeof messageId === "string" && !isActiveSkillContextId(messageId)) {
        trustedSourceIds.set(messageId, true);
      }
    }
    const sourceById = createPrivateMap<string, ChatUiMessage | null>();
    for (let index = 0; index < sourceMessages.length; index++) {
      if (!Object.hasOwn(sourceMessages, index)) continue;
      const message = sourceMessages[index]!;
      if (!message.id || !trustedSourceIds.has(message.id)) continue;
      if (
        sourceById.has(message.id) ||
        (message.role !== "assistant" && message.role !== "tool")
      ) {
        sourceById.set(message.id, null);
      } else {
        sourceById.set(message.id, message);
      }
    }

    return sourceById;
  }
  const sourceById = collectTrustedSourceMessages(trustedSourceMessageIds);

  function restoreMessagePolicyMetadata(
    message: AgentRuntimeMessage,
    sourceMessage: ChatUiMessage | null | undefined,
  ): AgentRuntimeMessage {
    if (message.role === "tool") {
      return inheritTrustedPlatformPolicyToolResultMetadata(message, (id) => sourceById.get(id));
    }
    if (sourceMessage?.role === "assistant" && message.role === "assistant") {
      return inheritTrustedPlatformPolicyMessageMetadata(sourceMessage, message);
    }
    return message;
  }

  const restoredMessages: AgentRuntimeMessage[] = [];
  for (let index = 0; index < runtimeMessages.length; index++) {
    if (!Object.hasOwn(runtimeMessages, index)) continue;
    const message = runtimeMessages[index]!;
    const sourceMessage = sourceById.get(message.id);
    const restoredMessage = restoreMessagePolicyMetadata(message, sourceMessage);
    restoredMessages[restoredMessages.length] = sourceMessage
      ? inheritTrustedHostedHistorySourceIdentity(sourceMessage, restoredMessage)
      : restoredMessage;
  }
  return restoredMessages;
}

/** Prepare hosted chat runtime messages. */
export async function prepareHostedChatRuntimeMessages(
  messages: readonly ChatUiMessage[],
  options: PrepareHostedChatRuntimeMessagesOptions = {},
): Promise<AgentRuntimeMessage[]> {
  if (!options.authToken || !options.apiUrl) {
    const runtimeMessages = await prepareAgentRuntimeMessagesFromUiMessages({
      trustedToolReplayMessageIds: options.trustedToolReplayMessageIds,
      messages,
      emptyConversationPrompt: options.emptyConversationPrompt,
      providerOwnedToolNames: options.providerOwnedToolNames,
      fileInputProvider: options.fileInputProvider,
      preserveProviderOwnedToolSourceMessageIds: options.providerReplayCheckpointMessageIds,
      abortSignal: options.abortSignal,
      fileContentFetchTimeoutMs: options.fileContentFetchTimeoutMs,
      historicalToolInputRetention: {
        ...options.historicalToolInputRetention,
        preserveSourceMessageIds: mergePreservedSourceMessageIds(
          options.providerReplayCheckpointMessageIds,
          options.trustedHostedHistoryMessageIds,
          options.historicalToolInputRetention?.preserveSourceMessageIds,
        ),
      },
    });
    const trustedRuntimeMessages = restoreTrustedHostedPolicyMetadataFromUiMessages(
      runtimeMessages,
      messages,
      options.trustedHostedHistoryMessageIds,
    );
    restoreTrustedHostedPlatformPolicyResultsFromServerHistory(trustedRuntimeMessages, {
      legacyLoadSkillReplayAllowed: options.legacyLoadSkillReplayAllowed,
      trustedMessageIds: options.trustedHostedHistoryMessageIds,
      sourceMessages: messages,
    });
    return trustedRuntimeMessages;
  }
  const authToken = options.authToken;
  const apiUrl = options.apiUrl;

  const runtimeMessages = await prepareAgentRuntimeMessagesFromUiMessages({
    trustedToolReplayMessageIds: options.trustedToolReplayMessageIds,
    messages,
    emptyConversationPrompt: options.emptyConversationPrompt,
    providerOwnedToolNames: options.providerOwnedToolNames,
    fileInputProvider: options.fileInputProvider,
    preserveProviderOwnedToolSourceMessageIds: options.providerReplayCheckpointMessageIds,
    abortSignal: options.abortSignal,
    fileContentFetchTimeoutMs: options.fileContentFetchTimeoutMs,
    historicalToolInputRetention: {
      ...options.historicalToolInputRetention,
      preserveSourceMessageIds: mergePreservedSourceMessageIds(
        options.providerReplayCheckpointMessageIds,
        options.trustedHostedHistoryMessageIds,
        options.historicalToolInputRetention?.preserveSourceMessageIds,
      ),
    },
    resolveFileUrl: ({ uploadId, part }) =>
      getRuntimeUploadUrl({
        apiUrl,
        authToken,
        uploadId,
        projectId: options.projectId ?? studioUploadProjectId(part.url, uploadId),
      }),
    onUnresolvableAttachment: options.onUnresolvableAttachment,
  });
  const trustedRuntimeMessages = restoreTrustedHostedPolicyMetadataFromUiMessages(
    runtimeMessages,
    messages,
    options.trustedHostedHistoryMessageIds,
  );
  restoreTrustedHostedPlatformPolicyResultsFromServerHistory(trustedRuntimeMessages, {
    legacyLoadSkillReplayAllowed: options.legacyLoadSkillReplayAllowed,
    trustedMessageIds: options.trustedHostedHistoryMessageIds,
    sourceMessages: messages,
  });
  return trustedRuntimeMessages;
}
