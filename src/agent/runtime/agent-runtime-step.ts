import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import { resolveRenamedPlatformToolName } from "#veryfront/tool/platform-tool-renames.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import {
  concatPrivateArrays,
  everyPrivateArray,
  filterPrivateArray,
  flatMapPrivateArray,
  joinPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  privateTextIndexOf,
  privateTextSlice,
  privateTextTrimEnd,
  privateTextTrimStart,
} from "#veryfront/security/private-text.ts";
import type { RemoteToolSource, Tool, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import { clearWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import type { ModelRuntime } from "#veryfront/provider";
import type { AgentConfig, AgentSystem, Message } from "../types.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import { filterToolsForSkill, type SkillToolAvailability } from "#veryfront/skill/allowed-tools.ts";
import {
  resolveSkillToolDisposition,
  resolveTrustedSkillLoaderToolName,
} from "../skill-tool-disposition.ts";
import type { ToolConfigEntry } from "./tool-helpers.ts";
import { filterToolsAfterSubmittedFormInput } from "./skill-policy-enforcement.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import type { RemoteIntegrationToolDiscoveryResult } from "#veryfront/integrations/remote-tools.ts";
import {
  getRuntimeRetainedBootstrapToolNames,
  getRuntimeToolBootstrapNames,
  resolveRuntimeToolLoading,
  snapshotConfiguredToolBootstrapNames,
  SOURCE_INTEGRATION_POLICY_CONTEXT_KEY,
} from "./runtime-tool-config.ts";
import {
  createToolExposurePlan,
  createToolExposureState,
  restoreToolExposureState,
  type ToolExposureCheckpoint,
  type ToolExposurePlan,
  type ToolExposureState,
} from "./tool-exposure.ts";
import {
  flattenSystemInstructions,
  hasRuntimeToolInventory,
  withRuntimeToolInventory,
} from "./tool-inventory.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import {
  getProviderToolProfile,
  selectProviderCompatibleToolNames,
} from "./provider-tool-compat.ts";
import type { VeryfrontCloudSurfaceId } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { resolveModelProviderOptionKey } from "./model-resolution.ts";
import { createProviderNativeToolExposureDefinitions } from "./provider-native-tool-inventory.ts";
import { resolveTrustedKnowledgeToolName } from "./knowledge-tools.ts";
import { isGenuineUserTurnMessage } from "./runtime-message-origin.ts";
import { inheritTerminalRunControl } from "./terminal-run-control.ts";

const ArrayIsArray = Array.isArray;
const ObjectHasOwn = Object.hasOwn;
const IntrinsicSet = Set;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicSetAdd = Set.prototype.add;
const IntrinsicSetHas = Set.prototype.has;

function setHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return IntrinsicReflectApply(IntrinsicSetHas, set, [value]) as boolean;
}

function collectToolNames(tools: readonly ToolDefinition[]): Set<string> {
  const names = new IntrinsicSet<string>();
  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index];
    if (tool !== undefined) IntrinsicReflectApply(IntrinsicSetAdd, names, [tool.name]);
  }
  return names;
}

export type AgentRuntimeStepMode = "generate" | "stream";

export type RuntimeStepToolLoader = (
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined,
  options?: {
    includeSkillTools?: boolean;
    includeIntegrationTools?: boolean;
    allowedRemoteToolNames?: string[];
    forwardedRemoteToolDefinitions?: ToolDefinition[];
    remoteToolSources?: RemoteToolSource[];
    remoteToolContext?: ToolExecutionContext;
    unavailableOptionalRemoteToolNames?: string[];
    unavailableOptionalRemoteToolPrefixes?: string[];
    onIntegrationToolDiscovery?: (result: RemoteIntegrationToolDiscoveryResult) => void;
    sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
    strictConfiguredToolsOnly?: boolean;
    frameworkLocalTools?: Record<string, Tool>;
    includeProviderSchemaHiddenTools?: boolean;
    callerAgentId?: string;
  },
) => Promise<ToolDefinition[]>;

export interface AgentRuntimeStepState {
  systemPrompt: AgentSystem;
  context?: Record<string, unknown>;
}

export type RuntimeStepStateResolver = (
  messages: Message[],
  runtimeContext: Record<string, unknown> | undefined,
  mode: AgentRuntimeStepMode,
  step: number,
  systemPrompt: AgentSystem,
  providerOptionKey: string | undefined,
  signal?: AbortSignal,
) => Promise<AgentRuntimeStepState>;

export interface PrepareAgentRuntimeStepInput {
  agentId: string;
  activeSkillId?: string | undefined;
  activeSkillToolAvailability: SkillToolAvailability | undefined;
  allowedRemoteToolNames: string[] | undefined;
  config: RuntimeAgentConfig;
  effectiveModel?: string;
  /** The authenticated gateway model's resolved wire surface, when available. */
  wireSurface?: VeryfrontCloudSurfaceId;
  /** Model ID whose provider tool limit applies, when it differs from `effectiveModel`. */
  toolSchemaModel?: string;
  /**
   * Schemas the runtime appends after planning (such as the tool-result
   * reader). The plan leaves this many slots under the provider tool limit.
   */
  reservedToolSlots?: number;
  modelRuntime?: ModelRuntime;
  excludedToolNames?: ReadonlySet<string>;
  forwardedRemoteToolDefinitions: ToolDefinition[] | undefined;
  getAvailableTools: RuntimeStepToolLoader;
  unavailableOptionalRemoteToolNames?: string[];
  unavailableOptionalRemoteToolPrefixes?: string[];
  supportsToolCalling: boolean;
  /** Load the authorized catalog for a pending startup skill even when the model cannot call tools. */
  includeStartupAuthorizedTools?: boolean;
  messages: Message[];
  mode: AgentRuntimeStepMode;
  providerOptionKey?: string;
  providerToolNames?: readonly string[];
  authorizedProviderToolNames?: readonly string[];
  remoteToolSources: RemoteToolSource[] | undefined;
  sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
  resolveRuntimeState: RuntimeStepStateResolver;
  runtimeContext: Record<string, unknown> | undefined;
  step: number;
  systemPrompt: AgentSystem;
  toolContextBase: ToolExecutionContext | undefined;
  strictConfiguredToolsOnly?: boolean;
  frameworkLocalTools?: Record<string, Tool>;
  toolExposureState?: ToolExposureState;
  toolExposureCheckpoint?: ToolExposureCheckpoint;
}

export interface PreparedAgentRuntimeStep {
  integrationToolDiscovery?: RemoteIntegrationToolDiscoveryResult;
  runtimeContext: Record<string, unknown> | undefined;
  systemPrompt: AgentSystem;
  toolContext: ToolExecutionContext;
  tools: ToolDefinition[];
  toolExposurePlan: ToolExposurePlan;
  /** Authorized catalog before per-step skill restrictions, for host-controlled startup loads. */
  startupAuthorizedTools: ToolDefinition[];
  /** Authored startup tools that provider schema capping must retain. */
  configuredBootstrapToolNames: readonly string[];
  /**
   * The knowledge search tool this step's model call must call: set on the
   * first step of a user turn when the agent's own knowledge search is visible.
   */
  requiredToolName?: string;
}

const INTEGRATION_TOOL_DISCOVERY_STATUS_HEADER = "Integration tool discovery status:";
const INTEGRATION_TOOL_DISCOVERY_STATUS_FOOTER = "End integration tool discovery status.";

function removeIntegrationToolDiscoveryStatusText(systemPrompt: string): string {
  const kept: string[] = [];
  let cursor = 0;
  while (true) {
    const headerIndex = privateTextIndexOf(
      systemPrompt,
      INTEGRATION_TOOL_DISCOVERY_STATUS_HEADER,
      cursor,
    );
    const footerIndex = headerIndex < 0 ? -1 : privateTextIndexOf(
      systemPrompt,
      INTEGRATION_TOOL_DISCOVERY_STATUS_FOOTER,
      headerIndex + INTEGRATION_TOOL_DISCOVERY_STATUS_HEADER.length,
    );
    if (footerIndex < 0) break;
    const text = privateTextTrimEnd(privateTextSlice(systemPrompt, cursor, headerIndex));
    kept[kept.length] = cursor === 0 ? text : privateTextTrimStart(text);
    cursor = footerIndex + INTEGRATION_TOOL_DISCOVERY_STATUS_FOOTER.length;
  }
  if (cursor === 0) return systemPrompt;
  kept[kept.length] = privateTextTrimStart(privateTextSlice(systemPrompt, cursor));
  return joinPrivateArray(filterPrivateArray(kept, (text) => text.length > 0), "\n\n");
}

function removeIntegrationToolDiscoveryStatus(systemPrompt: AgentSystem): AgentSystem {
  if (typeof systemPrompt === "string") {
    return removeIntegrationToolDiscoveryStatusText(systemPrompt);
  }

  return flatMapPrivateArray(systemPrompt, (message) => {
    const content = removeIntegrationToolDiscoveryStatusText(message.content);
    return content.length > 0 ? [{ ...message, content }] : [];
  });
}

export function withIntegrationToolDiscoveryStatus(
  systemPrompt: string,
  discovery: RemoteIntegrationToolDiscoveryResult | undefined,
): string;
export function withIntegrationToolDiscoveryStatus(
  systemPrompt: ChatSystemMessage[],
  discovery: RemoteIntegrationToolDiscoveryResult | undefined,
): ChatSystemMessage[];
export function withIntegrationToolDiscoveryStatus(
  systemPrompt: AgentSystem,
  discovery: RemoteIntegrationToolDiscoveryResult | undefined,
): AgentSystem;
export function withIntegrationToolDiscoveryStatus(
  systemPrompt: AgentSystem,
  discovery: RemoteIntegrationToolDiscoveryResult | undefined,
): AgentSystem {
  const basePrompt = removeIntegrationToolDiscoveryStatus(systemPrompt);
  let message: string | undefined;
  if (discovery?.status === "unavailable") {
    message =
      "Integration tool discovery is temporarily unavailable for this run. You must not treat this failure as an empty integration catalog. If the user needs an integration tool, explain that discovery is temporarily unavailable and ask the user to retry.";
  }

  if (!message) return basePrompt;
  const statusBlock =
    `${INTEGRATION_TOOL_DISCOVERY_STATUS_HEADER}\n\n${message}\n\n${INTEGRATION_TOOL_DISCOVERY_STATUS_FOOTER}`;
  return typeof basePrompt === "string"
    ? basePrompt.length > 0 ? `${basePrompt}\n\n${statusBlock}` : statusBlock
    : concatPrivateArrays<ChatSystemMessage>(basePrompt, [{
      role: "system",
      content: statusBlock,
    }]);
}

/**
 * An agent with a concrete tool map had this decided at construction, where the
 * skill tools were attached or not. `tools: true` draws from the registry on
 * every step instead, so the same rule has to be applied here or a bare agent
 * keeps `load_skill` on one path and loses it on the other.
 *
 * Asking per step also means this path picks up skills registered after the
 * agent was constructed.
 */
function shouldIncludeSkillTools(config: AgentConfig, agentId: string | undefined): boolean {
  return resolveSkillToolDisposition(config, agentId) === "inject";
}

function getTrustedAllowedSkillIds(
  input: PrepareAgentRuntimeStepInput,
): readonly string[] | undefined {
  const value = input.toolContextBase?.allowedSkillIds ?? input.runtimeContext?.allowedSkillIds;
  return ArrayIsArray(value) &&
      everyPrivateArray(value, (entry): entry is string => typeof entry === "string")
    ? value
    : undefined;
}

/**
 * A knowledge agent searches before it answers: the knowledge search tool the
 * first model call of a user turn must call, when the step shows the agent's
 * own search and the agent did not opt out. The execution loop decides which
 * call is the first of the turn (see `resolveStepToolChoice`).
 */
function resolveSearchFirstToolName(
  config: AgentConfig,
  knowledgeToolName: string | undefined,
  visibleTools: readonly ToolDefinition[],
): string | undefined {
  if (knowledgeToolName === undefined || config.knowledgeSearchFirst === false) return undefined;
  return somePrivateArray(visibleTools, (tool) => tool.name === knowledgeToolName)
    ? knowledgeToolName
    : undefined;
}

/**
 * Whether an execution starts a user turn: its last message is the user's, not
 * a tool result or a runtime-written recovery note.
 */
export function startsUserTurn(messages: readonly Message[]): boolean {
  const last = messages[messages.length - 1];
  return last !== undefined && isGenuineUserTurnMessage(last);
}

function reserveToolSlots(
  maxTools: number | undefined,
  reservedToolSlots: number | undefined,
): number | undefined {
  if (maxTools === undefined || reservedToolSlots === undefined || reservedToolSlots <= 0) {
    return maxTools;
  }
  return Math.max(0, maxTools - reservedToolSlots);
}

/** Measure complete preparation separately from model and event delivery. */
export async function prepareTracedAgentRuntimeStep(
  input: PrepareAgentRuntimeStepInput,
): Promise<PreparedAgentRuntimeStep> {
  return await withSpan("chat.prepareStep", () => prepareAgentRuntimeStep(input));
}

/** Resolve per-step runtime state and the tools visible for that step. */
export async function prepareAgentRuntimeStep(
  input: PrepareAgentRuntimeStepInput,
): Promise<PreparedAgentRuntimeStep> {
  const trustedAllowedSkillIds = getTrustedAllowedSkillIds(input);
  const hasTrustedBranch = input.toolContextBase !== undefined &&
    ObjectHasOwn(input.toolContextBase, "branch");
  const trustedBranch = input.toolContextBase?.branch;
  const runSignal = readSignal(input.toolContextBase);
  const runtimeState = await withSpan("chat.resolveStepState", () =>
    input.resolveRuntimeState(
      input.messages,
      hasTrustedBranch ? { ...input.runtimeContext, branch: trustedBranch } : input.runtimeContext,
      input.mode,
      input.step,
      input.systemPrompt,
      input.providerOptionKey ??
        resolveModelProviderOptionKey(
          input.effectiveModel ?? input.config.model,
          input.modelRuntime,
        ),
      runSignal,
    ));
  const toolContext: ToolExecutionContext = inheritTerminalRunControl(
    runtimeState.context,
    inheritTerminalRunControl(input.toolContextBase, {
      ...input.toolContextBase,
      ...runtimeState.context,
    }),
  );
  // An agent run started from a workflow tool step can be handed that step's
  // context. Its own tool calls are agent calls: a refused integration call returns
  // the error result (with its connect action) to the model instead of throwing.
  clearWorkflowToolStepContext(toolContext);
  if (hasTrustedBranch) {
    toolContext.branch = trustedBranch;
  }
  if (runSignal !== undefined) {
    toolContext.signal = runSignal;
    toolContext.abortSignal = runSignal;
  }
  if (trustedAllowedSkillIds !== undefined) {
    toolContext.allowedSkillIds = [...trustedAllowedSkillIds];
  }
  delete toolContext[SOURCE_INTEGRATION_POLICY_CONTEXT_KEY];
  if (input.sourceIntegrationPolicy !== undefined) {
    toolContext[SOURCE_INTEGRATION_POLICY_CONTEXT_KEY] = input.sourceIntegrationPolicy;
  }
  if (input.activeSkillId !== undefined) {
    toolContext.activeSkillId = input.activeSkillId;
  }
  if (input.activeSkillToolAvailability !== undefined) {
    toolContext.activeSkillToolAvailability = input.activeSkillToolAvailability;
  }

  let integrationToolDiscovery: RemoteIntegrationToolDiscoveryResult | undefined;
  // Host-controlled startup loads need the authorized catalog even when the
  // model itself cannot call tools; the model still sees no tool schemas.
  const configuredBootstrapNames = snapshotConfiguredToolBootstrapNames(
    input.config.bootstrapTools,
  );
  const optionalBootstrapNames = snapshotConfiguredToolBootstrapNames(
    input.config.optionalBootstrapTools,
    "optionalBootstrapTools",
  );
  const authorizedCatalog = input.supportsToolCalling || input.includeStartupAuthorizedTools ||
      configuredBootstrapNames.length > 0
    ? await withSpan("chat.loadStepTools", () =>
      input.getAvailableTools(input.config.tools, {
        callerAgentId: input.agentId,
        includeSkillTools: shouldIncludeSkillTools(input.config, input.agentId),
        allowedRemoteToolNames: input.allowedRemoteToolNames,
        forwardedRemoteToolDefinitions: input.forwardedRemoteToolDefinitions,
        remoteToolSources: input.remoteToolSources,
        remoteToolContext: toolContext,
        unavailableOptionalRemoteToolNames: input.unavailableOptionalRemoteToolNames,
        unavailableOptionalRemoteToolPrefixes: input.unavailableOptionalRemoteToolPrefixes,
        onIntegrationToolDiscovery: (result) => {
          if (input.supportsToolCalling) integrationToolDiscovery = result;
        },
        sourceIntegrationPolicy: input.sourceIntegrationPolicy,
        strictConfiguredToolsOnly: input.strictConfiguredToolsOnly,
        frameworkLocalTools: input.frameworkLocalTools,
        includeProviderSchemaHiddenTools: true,
      }))
    : [];
  let tools = input.supportsToolCalling ? authorizedCatalog : [];

  // Validate authored startup choices against the executable catalog before per-step restrictions.
  const startupAuthorizedTools = authorizedCatalog;

  if (input.activeSkillToolAvailability) {
    tools = filterToolsForSkill(tools, input.activeSkillToolAvailability);
  }
  tools = filterToolsAfterSubmittedFormInput(
    tools,
    input.messages,
    runtimeState.context,
    {
      id: input.activeSkillId,
      toolAvailability: input.activeSkillToolAvailability,
    },
  );
  const excludedToolNames = input.excludedToolNames;
  if (excludedToolNames !== undefined) {
    const included: ToolDefinition[] = [];
    for (let index = 0; index < tools.length; index++) {
      const tool = tools[index];
      if (tool !== undefined && !setHas(excludedToolNames, tool.name)) {
        included[included.length] = tool;
      }
    }
    tools = included;
  }
  if (
    integrationToolDiscovery?.status === "unavailable" &&
    input.forwardedRemoteToolDefinitions?.length
  ) {
    const forwardedToolNames = collectToolNames(input.forwardedRemoteToolDefinitions);
    const usableForwardedTools: ToolDefinition[] = [];
    for (let index = 0; index < tools.length; index++) {
      const tool = tools[index];
      if (tool !== undefined && setHas(forwardedToolNames, tool.name)) {
        usableForwardedTools[usableForwardedTools.length] = tool;
      }
    }
    if (usableForwardedTools.length > 0) {
      integrationToolDiscovery = { status: "ok", tools: usableForwardedTools };
    }
  }
  const existingToolNames = collectToolNames(tools);
  const providerToolDefinitions = createProviderNativeToolExposureDefinitions({
    model: input.effectiveModel ?? input.config.model,
    toolNames: input.providerToolNames ?? [],
  });
  for (let index = 0; index < providerToolDefinitions.length; index++) {
    const tool = providerToolDefinitions[index];
    if (tool !== undefined && !setHas(existingToolNames, tool.name)) {
      tools[tools.length] = tool;
      IntrinsicReflectApply(IntrinsicSetAdd, existingToolNames, [tool.name]);
    }
  }
  const toolExposureState = input.toolExposureState ?? createToolExposureState();
  if (input.toolExposureCheckpoint) {
    const restoredState = restoreToolExposureState(input.toolExposureCheckpoint, tools);
    toolExposureState.restoredToolNames = [...restoredState.loadedToolNames];
    toolExposureState.loadedToolNames.clear();
    for (const toolName of restoredState.loadedToolNames) {
      toolExposureState.loadedToolNames.add(toolName);
    }
  }
  // A host that already selected the model-visible loader (hosted runs hide
  // the unselected alias schema) supplies its bootstrap names. Otherwise
  // bootstrap the loader the skill catalog names, chosen by trusted
  // provenance; a project tool owning a loader spelling is never bootstrapped.
  let bootstrapToolNames = getRuntimeToolBootstrapNames(input.config);
  // The agent's own knowledge search, chosen by provenance. Search-first reads
  // it on every run; hosted runs fold it into the names they supply, so only a
  // direct run bootstraps it here.
  const knowledgeToolName = resolveTrustedKnowledgeToolName(
    input.config.tools,
    input.remoteToolSources,
  );
  let trustedKnowledgeToolName: string | undefined;
  if (bootstrapToolNames === undefined) {
    trustedKnowledgeToolName = knowledgeToolName;
    const trustedSkillLoaderToolName = resolveTrustedSkillLoaderToolName(input.config.tools);
    const provenanceBootstrapToolNames = new IntrinsicSet<string>();
    if (trustedSkillLoaderToolName !== undefined) {
      IntrinsicReflectApply(IntrinsicSetAdd, provenanceBootstrapToolNames, [
        trustedSkillLoaderToolName,
      ]);
    }
    bootstrapToolNames = provenanceBootstrapToolNames;
  }

  if (configuredBootstrapNames.length > 0) {
    const mergedBootstrap = new IntrinsicSet<string>(bootstrapToolNames);
    const authorizedNativeTools = createProviderNativeToolExposureDefinitions({
      model: input.effectiveModel ?? input.config.model,
      toolNames: input.authorizedProviderToolNames ?? input.providerToolNames ?? [],
    });
    const executableCatalog = concatPrivateArrays(startupAuthorizedTools, authorizedNativeTools);
    const isExecutable = (name: string) =>
      somePrivateArray(
        executableCatalog,
        (tool) => tool.name === name && !isRuntimeProviderSchemaHiddenTool(tool),
      );
    for (let index = 0; index < configuredBootstrapNames.length; index++) {
      // A name stored under either name of a renamed platform tool selects the
      // tool the catalog lists under the other name.
      const name = resolveRenamedPlatformToolName(configuredBootstrapNames[index]!, isExecutable);
      if (!isExecutable(name)) {
        throw CONFIG_INVALID.create({
          detail: "bootstrapTools contains a tool outside the authorized executable catalog",
        });
      }
      // A tool hidden by the active step's restrictions stays hidden.
      if (setHas(existingToolNames, name)) {
        IntrinsicReflectApply(IntrinsicSetAdd, mergedBootstrap, [name]);
      }
    }
    bootstrapToolNames = mergedBootstrap;
  }
  const maxVisibleTools = reserveToolSlots(
    getProviderToolProfile(
      input.toolSchemaModel ?? input.effectiveModel ?? input.config.model,
      input.wireSurface,
    ).maxTools,
    input.reservedToolSlots,
  );
  const toolLoadingMode = resolveRuntimeToolLoading(input.config).mode;
  const discoverySlotCount = toolLoadingMode === "proxy" ? 3 : 2;
  // Knowledge search joins the optional startup names, so it is shown only when
  // this step still authorizes it and the provider schema limit leaves room.
  const startupOptionalBootstrapNames = toolLoadingMode !== "eager" &&
      trustedKnowledgeToolName !== undefined &&
      !somePrivateArray(optionalBootstrapNames, (name) => name === trustedKnowledgeToolName)
    ? concatPrivateArrays(optionalBootstrapNames, [trustedKnowledgeToolName])
    : optionalBootstrapNames;
  if (startupOptionalBootstrapNames.length > 0) {
    const candidates = [...bootstrapToolNames];
    const isVisible = (name: string) =>
      setHas(existingToolNames, name) &&
      somePrivateArray(
        tools,
        (tool) => tool.name === name && !isRuntimeProviderSchemaHiddenTool(tool),
      );
    for (let index = 0; index < startupOptionalBootstrapNames.length; index++) {
      const name = resolveRenamedPlatformToolName(
        startupOptionalBootstrapNames[index]!,
        isVisible,
      );
      if (isVisible(name) && !setHas(bootstrapToolNames, name)) {
        candidates[candidates.length] = name;
      }
    }
    const selected = selectProviderCompatibleToolNames(candidates, {
      model: input.toolSchemaModel ?? input.effectiveModel ?? input.config.model,
      wireSurface: input.wireSurface,
      requiredToolNames: [...bootstrapToolNames],
      reservedToolSlots: (input.reservedToolSlots ?? 0) +
        (toolLoadingMode !== "eager" ? discoverySlotCount : 0),
    });
    for (const name of selected) {
      IntrinsicReflectApply(IntrinsicSetAdd, bootstrapToolNames, [name]);
    }
  }
  const toolExposurePlan = createToolExposurePlan({
    authorized: tools,
    mode: toolLoadingMode,
    state: toolExposureState,
    bootstrapToolNames,
    maxVisibleTools,
  });
  // An eager catalog is capped later by provider compatibility selection, which
  // retains the authored startup tools; only a deferred startup set can overflow.
  if (
    toolLoadingMode !== "eager" &&
    configuredBootstrapNames.length > 0 && maxVisibleTools !== undefined &&
    toolExposurePlan.visible.length > maxVisibleTools
  ) {
    throw CONFIG_INVALID.create({
      detail: "bootstrapTools exceeds the model's visible tool schema limit",
    });
  }
  const baseSystemPrompt = removeIntegrationToolDiscoveryStatus(runtimeState.systemPrompt);
  const instructionsWithToolInventory = hasRuntimeToolInventory(baseSystemPrompt)
    ? withRuntimeToolInventory(
      baseSystemPrompt,
      toolExposurePlan.visible.map((tool) => tool.name),
      // Preserve platform provenance for the same group map used on provider requests.
      toolExposurePlan.deferred,
      { proxy: toolExposurePlan.proxy },
    )
    : baseSystemPrompt;
  const systemPrompt = typeof baseSystemPrompt === "string" &&
      ArrayIsArray(instructionsWithToolInventory)
    ? flattenSystemInstructions(instructionsWithToolInventory)
    : instructionsWithToolInventory;

  const runtimeContext = hasTrustedBranch || trustedAllowedSkillIds !== undefined
    ? {
      ...runtimeState.context,
      ...(hasTrustedBranch ? { branch: trustedBranch } : {}),
      ...(trustedAllowedSkillIds === undefined
        ? {}
        : { allowedSkillIds: [...trustedAllowedSkillIds] }),
    }
    : runtimeState.context;

  return {
    integrationToolDiscovery,
    runtimeContext,
    systemPrompt,
    toolContext,
    tools: toolExposurePlan.visible,
    toolExposurePlan,
    startupAuthorizedTools,
    configuredBootstrapToolNames: concatPrivateArrays(
      configuredBootstrapNames,
      getRuntimeRetainedBootstrapToolNames(input.config),
    ),
    ...requiredToolNameField(
      resolveSearchFirstToolName(
        input.config,
        knowledgeToolName,
        toolExposurePlan.visible,
      ),
    ),
  };
}

function requiredToolNameField(name: string | undefined): { requiredToolName?: string } {
  return name === undefined ? {} : { requiredToolName: name };
}

/** Provider-neutral tool choice naming one tool; each provider adapter maps it. */
export type RuntimeNamedToolChoice = { type: "tool"; toolName: string };

/**
 * Provider-neutral tool choice that lets the model call no tool; each provider
 * adapter maps it.
 */
export const RUNTIME_NO_TOOL_CHOICE = "none";

/** The tool choice a runtime model call can carry. */
export type RuntimeStepToolChoice = RuntimeNamedToolChoice | typeof RUNTIME_NO_TOOL_CHOICE;

/**
 * Whether a model step is the last one a run's step budget allows, so it must
 * answer instead of calling tools. A run allowed one step only keeps its
 * tools: that step is its only chance to call one, and a caller that drives
 * the loop one step at a time continues it. Such a caller sets
 * `lastStepOfRun` when this runtime runs the last step of its own budget.
 */
export function isFinalAnswerStep(input: {
  runMaxSteps: number;
  step: number;
  maxSteps: number;
  lastStepOfRun?: boolean;
}): boolean {
  if (input.step + 1 < input.maxSteps) return false;
  return input.runMaxSteps > 1 || input.lastStepOfRun === true;
}

function hasRuntimeTool(runtimeTools: Readonly<Record<string, unknown>>): boolean {
  for (const name in runtimeTools) {
    if (ObjectHasOwn(runtimeTools, name)) return true;
  }
  return false;
}

/**
 * The tool choice a model call carries. On the last step the run's budget
 * allows, the model may call no tool, so the run ends with an answer built from
 * what it gathered instead of a tool call nothing will read. Otherwise it is
 * the step's required tool on the first model call of a user turn, when the
 * request still sends it and another step can answer with its result. Startup
 * skill loading before that call does not count; recovery notes and
 * tool-result continuations come after it. Exact model call capture records
 * either choice with the request.
 */
export function resolveStepToolChoice(
  requiredToolName: string | undefined,
  runtimeTools: Readonly<Record<string, unknown>> | undefined,
  step: { firstCallOfUserTurn: boolean; hasNextStep: boolean; finalAnswerStep?: boolean },
): { toolChoice?: RuntimeStepToolChoice } {
  if (runtimeTools === undefined) return {};
  if (step.finalAnswerStep === true) {
    return hasRuntimeTool(runtimeTools) ? { toolChoice: RUNTIME_NO_TOOL_CHOICE } : {};
  }
  if (requiredToolName === undefined) return {};
  if (!step.firstCallOfUserTurn || !step.hasNextStep) return {};
  if (!ObjectHasOwn(runtimeTools, requiredToolName)) return {};
  return { toolChoice: { type: "tool", toolName: requiredToolName } };
}
