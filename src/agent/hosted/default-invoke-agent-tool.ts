import { snapshotVeryfrontError, VeryfrontError } from "#veryfront/errors/types.ts";
import {
  type AgentSecurityConfig,
  readStreamMasking,
  warnAboutAgentSecurityOnce,
  withCallerStreamMasking,
} from "#veryfront/agent/agent-security-config.ts";
import { filterOutputPII } from "#veryfront/agent/middleware/security/validator.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import {
  renamedPlatformToolNameCounterpart,
  reservedRenamedPlatformToolNames,
  withRenamedPlatformToolNames,
} from "#veryfront/tool/platform-tool-renames.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import {
  hostedInheritedInvocationCredentialReader,
  hostedInheritedRootRunId,
  hostedInheritedTaskInput,
} from "./terminal-credential.ts";
import type { HostedTaskInput } from "./task-input.ts";
import { resolveHostedRuntimeSkillLoaderToolName } from "./cloud-runtime-system-messages.ts";
import {
  inheritHostedChildInferenceAuthority,
  scopeHostedChildInferenceAuthority,
} from "./inference-credential.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import {
  platformMcpLegacyName,
  withPlatformMcpToolNameAliases,
} from "../platform-mcp-tool-source.ts";
import { withPlatformHostToolAliases } from "../platform-host-tools.ts";
import type {
  AgentServiceSandboxToolsOptions,
  AgentServiceSandboxToolsResult,
} from "#veryfront/sandbox/agent-service-tools.ts";
import { createAgentServiceSandboxTools } from "#veryfront/sandbox/agent-service-tools.ts";
import {
  createRemoteMCPToolSource,
  createToolsFromRemoteDefinitions,
  type HostToolSet,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  sleepTool,
  type ToolExecutionContext,
} from "#veryfront/tool";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import type { AgentSystem } from "#veryfront/agent/types.ts";
import { buildExecuteToolTraceAttributes } from "./trace-attributes.ts";
import type {
  ChildRunExecutionResult,
  ChildRunExecutionSnapshot,
} from "../child-run/execution-snapshot.ts";
import { isChildRunAbortError, throwIfChildRunAborted } from "../child-run/execution-support.ts";
import type { ConversationRunEvent } from "../conversation/run-events.ts";
import { bootstrapHostedChildRunWithSelection } from "./child-bootstrap.ts";
import { createHostedChildExecutionLogWriter } from "./child-execution-logging.ts";
import {
  type StartedHostedChildForkRuntime,
  startHostedChildForkRuntimeWithHostTools,
  type StartHostedChildForkRuntimeWithHostToolsInput,
} from "./child-fork-runtime-start.ts";
import { prepareDefaultHostedChildForkSandboxToolSources } from "./child-fork-tool-sources.ts";
import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { executeHostedChildForkToolInput } from "./child-fork-execution-runner.ts";
import { createHostedChildInvokeTool } from "./child-invoke-tool.ts";
import {
  HostedChildAgentResolutionError,
  hostedChildAgentResolutionErrorCodes,
  isHostedChildModelAllowed,
} from "./project-agent-definition-resolver.ts";
import {
  isTruncatedHostedChildErrorMessage,
  runHostedChildExecutionLifecycle,
  shouldSkipHostedChildTerminalPersistence,
} from "./child-lifecycle.ts";
import { createLiveStudioMcpTools } from "../project/live-studio-mcp-tools.ts";
import {
  applyAgentProjectContextChange,
  type MutableAgentProjectContext,
} from "../project/context.ts";
import {
  buildHostedDurableChildInvokeFailureResult,
  createHostedDurableChildInvokeTraceRecorder,
  executeHostedDurableChildFork,
  executeHostedLocalChildInvoke,
  type HostedDurableChildExecutionOptions,
  type HostedDurableChildInvokeResult,
  type HostedDurableChildSuccess,
} from "./durable-child-fork-execution.ts";
import type { HostedChildRunIdentifiers } from "./child-status.ts";
import {
  getHostedChildForkToolInputSchema,
  type HostedChildForkRuntimeConfig,
  type HostedChildForkToolInput,
  type HostedChildInvocationContext,
  withHostedChildInvocationContext,
  withResolvedHostedChildForkDescription,
} from "./child-tool-input.ts";
import type {
  DefaultHostedChildForkToolAssemblyResult,
  DefaultHostedChildForkToolAssemblySourceResult,
} from "./child-requested-tools.ts";
import { prepareDefaultHostedChildForkToolAssembly } from "./child-requested-tools.ts";
import { clientAllowsStudioMcp, type RuntimeClientProfile } from "../runtime/client-profile.ts";
import {
  getForkRuntimeAllowedToolNames,
  getProviderNativeToolNames,
} from "../runtime/provider-native-tool-inventory.ts";
import type { RuntimeLoadSkillToolContext } from "../runtime/load-skill-tool.ts";
import type { RuntimeReasoningOption } from "../types.ts";
import { withRootOwnedChildResultHint } from "../conversation/delegation-policy.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { getRuntimeSourceIntegrationPolicyFromContext } from "../runtime/runtime-tool-config.ts";
import { buildHostedChildForkInstructions } from "./child-fork-instructions.ts";
import {
  type HostedProjectReferenceResolver,
  requireConfirmedHostedProjectReference,
  resolveHostedProjectReference,
} from "./project-reference-resolver.ts";
import {
  getActiveHostedRunEventWriterCapability,
  type HostedRunEventWriterCapability,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";

/** Context for default hosted invoke agent. */
export type DefaultHostedInvokeAgentContext = MutableAgentProjectContext & {
  authToken: string;
  clientProfile?: RuntimeClientProfile | null;
  model?: string;
  conversationId?: string;
  runId?: string;
  agentId?: string;
  parentRunId?: string;
  rootRunId?: string;
  taskInput?: HostedTaskInput;
  parentMessageId?: string;
  veryfrontInvocationContext?: HostedChildInvocationContext;
  publishParentRunEvents?: (events: ConversationRunEvent[]) => Promise<void> | void;
  availableToolNames?: string[];
  steeringRevision?: number;
};

/** Configuration used by default hosted invoke agent. */
export type DefaultHostedInvokeAgentConfig = {
  apiUrl: string;
  apiMcpUrl: string;
  studioMcpUrl?: string | null;
  mcpServers?: readonly AgentServiceMcpServerConfig[];
};

/** Resolved project-agent settings applied to a fixed hosted child run. */
export type DefaultHostedChildAgentExecutionConfig = {
  system: AgentSystem;
  /** Canonical startup skill authored by the target agent, never inherited. */
  bootstrapSkill?: string;
  model?: string;
  temperature?: number;
  parallelToolCalls?: boolean;
  /** Protections authored on the target agent. */
  security?: AgentSecurityConfig;
  maxSteps?: number;
  thinking?: HostedChildForkToolInput["thinking"];
  toolNames?: string[];
  /**
   * Tool names the child's agent configuration denied explicitly (`false`
   * entries). An authorization ceiling for child execution: explicit
   * `invoke_agent` tool requests cannot re-enable them, and they are removed
   * from the assembled fork tool sources.
   */
  deniedToolNames?: string[];
  mcpServers?: readonly AgentServiceMcpServerConfig[];
  availableSkillIds?: string[];
  skillSelectorPolicy?: import("#veryfront/skill/selector.ts").ResolvedSkillSelectorPolicy;
  skillSourcePaths?: Readonly<Record<string, string>>;
  loadedSkillResponses?: RuntimeLoadSkillToolContext["loadedSkillResponses"];
  loadedSkillReferenceResponses?: RuntimeLoadSkillToolContext["loadedSkillReferenceResponses"];
  delegateIds?: string[];
  /**
   * Whether the child may receive this deployment's locally discovered host
   * tools. Set only for an agent this deployment discovered itself. Absent
   * means no local tools: an agent read from the API (another project, or one
   * this deployment does not ship) never runs the calling project's code or
   * credentials.
   */
  localHostTools?: boolean;
  /**
   * Models an `invoke_agent.model` override may select. An override outside a
   * non-empty list fails the child with `CHILD_AGENT_MODEL_NOT_ALLOWED`.
   */
  allowedModels?: string[];
  /**
   * Provider-native tool bindings that are not also callable tool grants. They
   * stay in `toolNames` so the provider can bind them, but a host, MCP or
   * project tool with the same name is never selected for the child (for
   * example when the child model does not support the provider tool).
   */
  providerOnlyToolNames?: string[];
};

/** Public API contract for default hosted invoke agent logger. */
export type DefaultHostedInvokeAgentLogger = {
  debug(message: string, metadata?: Record<string, unknown>): void;
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(message: string, metadata?: Record<string, unknown>): void;
};

/** Public API contract for default hosted invoke agent trace attributes. */
export type DefaultHostedInvokeAgentTraceAttributes = Record<
  string,
  string | number | boolean | readonly (string | number | boolean)[] | null | undefined
>;

/** Public API contract for default hosted invoke agent trace. */
export type DefaultHostedInvokeAgentTrace = <TResult>(
  operationName: string,
  operation: () => TResult,
) => TResult;

/** Result returned from default hosted invoke agent tool. */
export type DefaultHostedInvokeAgentToolResult =
  | ChildRunExecutionResult
  | HostedDurableChildInvokeResult;

/** Public API contract for default hosted invoke agent project refresh. */
export type DefaultHostedInvokeAgentProjectRefresh<
  TContext extends DefaultHostedInvokeAgentContext,
> = (
  context: TContext,
) => Promise<void> | void;

/**
 * Options for the default hosted invoke-agent tool.
 * `runEventWriterCapability` carries the current parent run's authority and is
 * delegated internally after each durable child run is persisted.
 */
export type DefaultHostedInvokeAgentToolOptions<TContext extends DefaultHostedInvokeAgentContext> =
  {
    context: TContext;
    /** Opaque exact-parent authority used to persist durable delegated child events. */
    runEventWriterCapability?: HostedRunEventWriterCapability;
    getConfig: () => DefaultHostedInvokeAgentConfig;
    logger: DefaultHostedInvokeAgentLogger;
    trace: DefaultHostedInvokeAgentTrace;
    setTraceAttributes: (attributes: DefaultHostedInvokeAgentTraceAttributes) => void;
    createBashTool: AgentServiceSandboxToolsOptions["createBashTool"];
    /** Protections of the calling agent. A child can take over its streaming masking. */
    inheritedSecurity?: AgentSecurityConfig;
    /** Whether `resolveModelId` names models that run through Veryfront Cloud. */
    hostedModel?: boolean;
    resolveModelId: (model: string) => string;
    resolveProvider: (modelId: string) => string;
    resolveProviderOptions?: (
      forkModel: string,
      thinkingConfig: HostedChildForkRuntimeConfig["thinkingConfig"],
    ) => Record<string, unknown> | undefined;
    resolveReasoning?: (
      forkModel: string,
      thinkingConfig: HostedChildForkRuntimeConfig["thinkingConfig"],
    ) => RuntimeReasoningOption | undefined;
    resolveModelThinking?: (modelId: string) => HostedChildForkRuntimeConfig["thinkingConfig"];
    shouldRethrowError?: (error: unknown) => boolean;
    buildGlobalTools?: (
      context: TContext,
      childAgentId: string,
      childConfig?: DefaultHostedChildAgentExecutionConfig,
      durableChildRun?: HostedChildRunIdentifiers,
    ) => HostToolSet;
    resolveChildAgentExecutionConfig?: (
      childAgentId: string,
      projectId: string,
      lookup?: { abortSignal?: AbortSignal },
    ) => Promise<DefaultHostedChildAgentExecutionConfig | undefined>;
    resolveProjectReference?: HostedProjectReferenceResolver;
    refreshProjectSkillIds?: DefaultHostedInvokeAgentProjectRefresh<TContext>;
    /** Require a durable child run: without a parent run to record under, fail instead of running locally. */
    requireDurableInvokeAgent?: boolean;
    defaultModel?: string;
    defaultMaxSteps?: number;
    resolveChildAgentId?: (input: DefaultHostedInvokeAgentInput) => string;
    createAgentServiceSandboxTools?: (
      input: AgentServiceSandboxToolsOptions,
    ) => Promise<AgentServiceSandboxToolsResult>;
    createRemoteToolSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
    createToolsFromRemoteDefinitions?: typeof createToolsFromRemoteDefinitions;
    createLiveStudioTools?: Parameters<typeof prepareDefaultHostedChildForkSandboxToolSources>[0][
      "createLiveStudioTools"
    ];
    startRuntime?: (
      input: StartHostedChildForkRuntimeWithHostToolsInput<DefaultHostedInvokeAgentTraceAttributes>,
    ) => StartedHostedChildForkRuntime | Promise<StartedHostedChildForkRuntime>;
  };

const defaultHostedInvokeAgentSelectionFields = (v: SchemaValidator) => ({
  agent_id: v.string()
    .min(1, "agent_id is required")
    // Local providers cannot compile the nonblank regex into a sampling grammar.
    .refine((value: string) => /\S/.test(value), "agent_id must not be blank")
    .describe("Built-in child agent type or user-defined agent id."),
});

export const getDefaultHostedInvokeAgentSelectionSchema = defineSchema((v) =>
  v.object(defaultHostedInvokeAgentSelectionFields(v))
);

/** Schema for default hosted invoke agent selection.
 * @deprecated Use getDefaultHostedInvokeAgentSelectionSchema()
 */
export const defaultHostedInvokeAgentSelectionSchema = lazySchema(
  getDefaultHostedInvokeAgentSelectionSchema,
);

export const getDefaultHostedInvokeAgentInputSchema = defineSchema((v) =>
  getHostedChildForkToolInputSchema().extend(defaultHostedInvokeAgentSelectionFields(v))
);

/** Schema for default hosted invoke agent input.
 * @deprecated Use getDefaultHostedInvokeAgentInputSchema()
 */
export const defaultHostedInvokeAgentInputSchema = lazySchema(
  getDefaultHostedInvokeAgentInputSchema,
);

/** Input payload for default hosted invoke agent. */
type ParsedDefaultHostedInvokeAgentInput = InferSchema<
  ReturnType<typeof getDefaultHostedInvokeAgentInputSchema>
>;
/** Default hosted invoke agent input as the model sends it: `description` may be absent. */
export type DefaultHostedInvokeAgentToolCallInput =
  & Omit<ParsedDefaultHostedInvokeAgentInput, "context">
  & {
    context?: ParsedDefaultHostedInvokeAgentInput["context"];
  };
/** Default hosted invoke agent input with the task description resolved. */
export type DefaultHostedInvokeAgentInput =
  & Omit<DefaultHostedInvokeAgentToolCallInput, "description">
  & {
    description: string;
  };

const DEFAULT_USER_AGENT_MODEL = "opus";
const DEFAULT_USER_AGENT_MAX_STEPS = 80;
const DURABLE_INVOKE_CONTEXT_UNAVAILABLE = "DURABLE_INVOKE_CONTEXT_UNAVAILABLE";
const DURABLE_INVOKE_SETUP_FAILED = "DURABLE_INVOKE_SETUP_FAILED";

function resolveDefaultChildAgentId(input: DefaultHostedInvokeAgentInput): string {
  return input.agent_id.trim();
}

function resolveChildAgentId(
  options: Pick<
    DefaultHostedInvokeAgentToolOptions<DefaultHostedInvokeAgentContext>,
    "resolveChildAgentId"
  >,
  input: DefaultHostedInvokeAgentInput,
): string {
  return options.resolveChildAgentId?.(input) ?? resolveDefaultChildAgentId(input);
}

async function refreshProjectSkillIds<TContext extends DefaultHostedInvokeAgentContext>(
  options: Pick<
    DefaultHostedInvokeAgentToolOptions<TContext>,
    "context" | "refreshProjectSkillIds"
  >,
): Promise<void> {
  await options.refreshProjectSkillIds?.(options.context);
}

async function applyRequestedProjectId<TContext extends DefaultHostedInvokeAgentContext>(
  options: Pick<
    DefaultHostedInvokeAgentToolOptions<TContext>,
    "context" | "refreshProjectSkillIds"
  >,
  projectId: string,
  projectSlug?: string,
): Promise<void> {
  if (!applyAgentProjectContextChange(options.context, projectId, projectSlug)) {
    return;
  }

  await refreshProjectSkillIds(options);
}

async function prepareForkToolSources<TContext extends DefaultHostedInvokeAgentContext>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
  config: DefaultHostedInvokeAgentConfig,
  childAgentId: string,
  childConfig: DefaultHostedChildAgentExecutionConfig | undefined,
  abortSignal?: AbortSignal,
  durableChildRun?: HostedChildRunIdentifiers,
): Promise<DefaultHostedChildForkToolAssemblySourceResult> {
  throwIfChildRunAborted(abortSignal);

  // A fork receives only its own admitted binding; a parent's binding cannot
  // leak through the otherwise shared project execution context.
  const taskInput = durableChildRun && options.context.projectId
    ? hostedInheritedTaskInput(durableChildRun, options.context.projectId)
    : undefined;
  const childContext = {
    ...options.context,
    runId: durableChildRun?.childRunId,
    agentId: childAgentId,
    taskInput,
    rootRunId: durableChildRun && options.context.projectId
      ? hostedInheritedRootRunId(durableChildRun, options.context.projectId) ?? taskInput?.rootRunId
      : undefined,
  };

  inheritHostedChildInferenceAuthority(childContext, options.context);

  const globalTools = withPlatformHostToolAliases(
    {
      sleep: markTrustedHostToolProvenance(sleepTool),
    },
    options.buildGlobalTools?.(
      childContext,
      childAgentId,
      childConfig,
      durableChildRun,
    ) ?? {},
  );

  const getAuthToken = durableChildRun
    ? hostedInheritedInvocationCredentialReader(durableChildRun)
    : undefined;
  if (durableChildRun?.childCanonicalRunId && !getAuthToken) {
    throw new Error("Inherited child invocation authority is required");
  }
  return prepareDefaultHostedChildForkSandboxToolSources({
    authToken: getAuthToken ? getAuthToken() : options.context.authToken,
    ...(getAuthToken ? { getAuthToken } : {}),
    apiUrl: config.apiUrl,
    apiMcpUrl: config.apiMcpUrl,
    studioMcpUrl: config.studioMcpUrl,
    mcpServers: config.mcpServers,
    clientProfile: options.context.clientProfile,
    getProjectId: () => options.context.projectId || null,
    conversationId: options.context.conversationId,
    globalTools,
    abortSignal,
    isAbortError: isChildRunAbortError,
    logger: options.logger,
    createBashTool: options.createBashTool,
    createAgentServiceSandboxTools: options.createAgentServiceSandboxTools ??
      createAgentServiceSandboxTools,
    createLiveStudioTools: options.createLiveStudioTools ?? createLiveStudioMcpTools,
    createRemoteToolSource: options.createRemoteToolSource ?? createRemoteMCPToolSource,
    createToolsFromRemoteDefinitions: options.createToolsFromRemoteDefinitions ??
      createToolsFromRemoteDefinitions,
    onConfirmedStudioProjectSwitch: (projectId, confirmedProject) =>
      applyRequestedProjectId(options, projectId, confirmedProject?.projectSlug),
  });
}

/**
 * Removes explicitly denied tool names from the assembled fork tool set. The
 * assembled sources contain the full discovered and remote catalogs, so an
 * unrestricted child selector (or an explicit request) would otherwise still
 * surface a tool the child's agent configuration switched off.
 */
function withoutDeniedForkTools(
  toolSources: DefaultHostedChildForkToolAssemblySourceResult,
  deniedToolNames: readonly string[] | undefined,
  selectedToolNames?: readonly string[],
): DefaultHostedChildForkToolAssemblySourceResult {
  if (!toolSources.ok || !deniedToolNames?.length) {
    return toolSources;
  }
  const denied = new Set(deniedToolNames);
  const selected = new Set(selectedToolNames ?? []);
  const entries = Object.entries(toolSources.forkTools);
  const projectToolNames = new Set<string>();
  for (const [name, tool] of entries) {
    if (hasTrustedHostToolProvenance(tool)) continue;
    projectToolNames.add(name);
    if (tool.shortName !== undefined) projectToolNames.add(tool.shortName);
  }
  return {
    ...toolSources,
    forkTools: Object.fromEntries(
      entries.filter(([toolName, tool]) => {
        if (denied.has(toolName) || (tool.shortName !== undefined && denied.has(tool.shortName))) {
          return false;
        }
        if (!hasTrustedHostToolProvenance(tool)) return true;
        const legacyName = platformMcpLegacyName(toolName);
        // A denial of either name of a renamed platform tool denies the platform
        // tool under both names, whether or not a project tool carries the
        // written name and whether or not the child selects the tool. Any other
        // platform tool keeps the selection and collision rules.
        const renamedName = renamedPlatformToolNameCounterpart(legacyName);
        if (renamedName !== undefined) {
          return !denied.has(legacyName) && !denied.has(`veryfront__${legacyName}`) &&
            !denied.has(renamedName) && !denied.has(`veryfront__${renamedName}`);
        }
        if (selected.has(toolName)) return true;
        const hasProjectCollision = projectToolNames.has(legacyName);
        return !denied.has(`veryfront__${legacyName}`) &&
          (hasProjectCollision || !denied.has(legacyName));
      }),
    ),
  };
}

/**
 * Names a child request may not select. A denial of either name of a renamed
 * platform tool also excludes the other name, unless a project tool of the
 * assembled catalog carries that name: a project tool is excluded only by the
 * exact name written.
 */
function forkExcludedToolNames(
  deniedToolNames: readonly string[],
  toolSources: DefaultHostedChildForkToolAssemblySourceResult,
): Set<string> {
  const projectToolNames = new Set<string>();
  if (toolSources.ok) {
    for (const [name, tool] of Object.entries(toolSources.forkTools)) {
      if (hasTrustedHostToolProvenance(tool)) continue;
      projectToolNames.add(name);
      if (tool.shortName !== undefined) projectToolNames.add(tool.shortName);
    }
  }
  const excluded = new Set(deniedToolNames);
  for (const deniedName of deniedToolNames) {
    const renamedName = renamedPlatformToolNameCounterpart(deniedName);
    if (renamedName !== undefined && !projectToolNames.has(renamedName)) excluded.add(renamedName);
    // The reserved names only ever name the platform tool.
    for (const reservedName of reservedRenamedPlatformToolNames(deniedName)) {
      excluded.add(reservedName);
    }
  }
  return excluded;
}

/**
 * Drops callable tools that merely share a name with a provider-only binding.
 * A tool whose own (qualified) name the agent explicitly selected is kept: the
 * collision is only with its short name, not with the selection.
 */
function withoutProviderOnlyForkTools(
  toolSources: DefaultHostedChildForkToolAssemblySourceResult,
  providerOnlyToolNames: readonly string[] | undefined,
  selectedToolNames?: readonly string[],
): DefaultHostedChildForkToolAssemblySourceResult {
  if (!toolSources.ok || !providerOnlyToolNames?.length) return toolSources;
  const providerOnly = new Set(providerOnlyToolNames);
  const selected = new Set(selectedToolNames ?? []);
  return {
    ...toolSources,
    forkTools: Object.fromEntries(
      Object.entries(toolSources.forkTools).filter(([toolName, tool]) =>
        !providerOnly.has(toolName) &&
        !(hasTrustedHostToolProvenance(tool) &&
          providerOnly.has(platformMcpLegacyName(toolName)) && !selected.has(toolName)) &&
        (tool.shortName === undefined || !providerOnly.has(tool.shortName) ||
          selected.has(toolName))
      ),
    ),
  };
}

function getUnavailableOptionalStudioToolNames(
  config: DefaultHostedInvokeAgentConfig,
  clientProfile: RuntimeClientProfile | null | undefined,
): Set<string> | undefined {
  if (config.studioMcpUrl && clientAllowsStudioMcp(clientProfile)) {
    return undefined;
  }

  const unavailableNames = new Set<string>();
  for (const server of config.mcpServers ?? []) {
    if (server.kind !== "veryfront-studio" || server.required !== false) continue;
    unavailableNames.add("studio_*");
    unavailableNames.add("veryfront__studio_*");
    for (const toolName of withPlatformMcpToolNameAliases(server.toolPolicy?.allow ?? [])) {
      unavailableNames.add(toolName);
    }
  }

  return unavailableNames.size === 0 ? undefined : unavailableNames;
}

function isUnavailableOptionalStudioTool(
  toolName: string,
  unavailableNames: ReadonlySet<string> | undefined,
): boolean {
  return unavailableNames?.has(toolName) === true ||
    (unavailableNames?.has("studio_*") === true && toolName.startsWith("studio_")) ||
    (unavailableNames?.has("veryfront__studio_*") === true &&
      toolName.startsWith("veryfront__studio_"));
}

function withoutUnavailableOptionalStudioRequestedTools(input: {
  requestedTools?: HostedChildForkToolInput["tools"];
  config: DefaultHostedInvokeAgentConfig;
  clientProfile: RuntimeClientProfile | null | undefined;
  toolSources: DefaultHostedChildForkToolAssemblySourceResult;
  provider: string;
  forkModel?: string;
  hostedModel?: boolean;
}): HostedChildForkToolInput["tools"] {
  if (!input.requestedTools?.length || !input.toolSources.ok) return input.requestedTools;
  const unavailableNames = getUnavailableOptionalStudioToolNames(input.config, input.clientProfile);
  if (unavailableNames === undefined) return input.requestedTools;

  const availableNames = new Set(getForkRuntimeAllowedToolNames({
    provider: input.provider,
    forkModel: input.forkModel,
    forkTools: input.toolSources.forkTools,
  }));
  for (
    const toolName of getProviderNativeToolNames({
      provider: input.provider,
      model: input.forkModel,
      hosted: input.hostedModel,
    })
  ) {
    availableNames.add(toolName);
  }
  const requestedTools = input.requestedTools.filter((toolName) =>
    !isUnavailableOptionalStudioTool(toolName, unavailableNames) || availableNames.has(toolName)
  );
  return requestedTools.length === input.requestedTools.length
    ? input.requestedTools
    : requestedTools;
}

async function prepareForkToolAssembly<TContext extends DefaultHostedInvokeAgentContext>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
  config: DefaultHostedInvokeAgentConfig,
  input: {
    childAgentId: string;
    childConfig?: DefaultHostedChildAgentExecutionConfig;
    provider: string;
    forkModel: string;
    hostedModel?: boolean;
    effectivePrompt: string;
    requestedTools?: HostedChildForkToolInput["tools"];
    abortSignal?: AbortSignal;
    durableChildRun?: HostedChildRunIdentifiers;
  },
): Promise<DefaultHostedChildForkToolAssemblyResult> {
  const assembledSources = await prepareForkToolSources(
    options,
    config,
    input.childAgentId,
    input.childConfig,
    input.abortSignal,
    input.durableChildRun,
  );
  const toolSources = withoutProviderOnlyForkTools(
    withoutDeniedForkTools(
      assembledSources,
      input.childConfig?.deniedToolNames,
      input.childConfig?.toolNames,
    ),
    input.childConfig?.providerOnlyToolNames,
    input.childConfig?.toolNames,
  );
  const requestedTools = withoutUnavailableOptionalStudioRequestedTools({
    requestedTools: input.requestedTools,
    config,
    clientProfile: options.context.clientProfile,
    toolSources,
    provider: input.provider,
    forkModel: input.forkModel,
    hostedModel: input.hostedModel,
  });

  const toolAssembly = await prepareDefaultHostedChildForkToolAssembly({
    prepareToolSources: () => Promise.resolve(toolSources),
    provider: input.provider,
    forkModel: input.forkModel,
    hostedModel: input.hostedModel,
    effectivePrompt: input.effectivePrompt,
    requestedTools,
    allowedTools: input.childConfig?.toolNames,
    ...(input.childConfig?.deniedToolNames?.length
      ? {
        excludedTools: forkExcludedToolNames(input.childConfig.deniedToolNames, assembledSources),
      }
      : {}),
    activeProjectId: options.context.projectId || null,
    activeBranchId: options.context.branchId,
    logger: options.logger,
    onSteeringMutation: async (mutation) => {
      if (mutation.instructionsChanged || mutation.skillsChanged) {
        options.context.steeringRevision = (options.context.steeringRevision ?? 0) + 1;
      }

      if (mutation.skillsChanged) {
        await refreshProjectSkillIds(options);
      }
    },
  });

  if (toolAssembly.ok) {
    options.context.availableToolNames = toolAssembly.availableToolNames;
  }

  return toolAssembly;
}

function buildInstrumentation<TContext extends DefaultHostedInvokeAgentContext>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
) {
  return {
    trace: options.trace,
    setTraceAttributes: options.setTraceAttributes,
    buildToolTraceAttributes: ({ toolName, toolCallId }: {
      toolName: string;
      toolCallId: string | undefined;
    }) =>
      buildExecuteToolTraceAttributes({
        toolName,
        toolCallId,
      }),
    tracePart: async ({ partType }: { partType: string }) => {
      await options.trace("invoke_agent.childStreamPart", async () => {
        options.setTraceAttributes({
          "conversation.id": options.context.conversationId ?? "unknown",
          "run.id": options.context.parentRunId ?? "unknown",
          "stream.part.type": partType,
        });
      });
    },
    debug: (message: string, metadata?: Record<string, unknown>) =>
      options.logger.debug(message, metadata),
    warn: (message: string, metadata?: Record<string, unknown>) =>
      options.logger.warn(message, metadata),
    error: (message: string, metadata?: Record<string, unknown>) =>
      options.logger.error(message, metadata),
  };
}

async function executeForkTask<TContext extends DefaultHostedInvokeAgentContext>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
  input: HostedChildForkToolInput,
  execution: {
    toolCallId: string;
    abortSignal?: AbortSignal;
    sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
    requestToolApproval?: ToolExecutionContext["requestToolApproval"];
  },
  runtimeOptions: {
    childAgentId: string;
    childConfig?: DefaultHostedChildAgentExecutionConfig;
    onSettled?: (snapshot: ChildRunExecutionSnapshot) => void | Promise<void>;
    durableChildRun?: HostedChildRunIdentifiers;
    runEventWriterCapability?: HostedRunEventWriterCapability;
  },
): Promise<ChildRunExecutionResult> {
  const baseConfig = options.getConfig();
  const config = runtimeOptions.childConfig?.mcpServers === undefined
    ? baseConfig
    : { ...baseConfig, mcpServers: runtimeOptions.childConfig.mcpServers };
  const forkInput = withHostedChildInvocationContext(input, {
    parentConversationId: options.context.conversationId,
    conversationId: options.context.conversationId,
    parentRunId: options.context.parentRunId,
    parentMessageId: options.context.parentMessageId,
    toolCallId: execution.toolCallId,
    trustedInvocationContext: options.context.veryfrontInvocationContext,
  });
  const invocationContext = forkInput.context?.veryfront_invocation_context as
    | HostedChildInvocationContext
    | undefined;
  const scopedOptions = {
    ...options,
    context: {
      ...options.context,
      ...(invocationContext ? { veryfrontInvocationContext: invocationContext } : {}),
    },
  };
  const instrumentation = buildInstrumentation(scopedOptions);
  const security = withCallerStreamMasking(
    runtimeOptions.childConfig?.security,
    options.inheritedSecurity,
  );
  const masksErrors = readStreamMasking(security) === true;
  const writeHostedChildExecutionLog = createHostedChildExecutionLogWriter(options.logger);

  const revokeChildInference = scopeHostedChildInferenceAuthority(
    scopedOptions.context,
    options.context,
    execution.abortSignal,
  );
  try {
    return await executeHostedChildForkToolInput<DefaultHostedInvokeAgentTraceAttributes>({
      apiUrl: config.apiUrl,
      authToken: scopedOptions.context.authToken,
      ...(runtimeOptions.runEventWriterCapability
        ? { runEventWriterCapability: runtimeOptions.runEventWriterCapability }
        : {}),
      projectId: scopedOptions.context.projectId || null,
      forkInput,
      ...(runtimeOptions.childConfig?.bootstrapSkill === undefined
        ? {}
        : { bootstrapSkill: runtimeOptions.childConfig.bootstrapSkill }),
      ...(runtimeOptions.childConfig?.parallelToolCalls === undefined
        ? {}
        : { parallelToolCalls: runtimeOptions.childConfig.parallelToolCalls }),
      security,
      toolCallId: execution.toolCallId,
      contextModel: scopedOptions.context.model,
      defaultModel: options.defaultModel ?? DEFAULT_USER_AGENT_MODEL,
      defaultMaxSteps: runtimeOptions.childConfig?.maxSteps ??
        options.defaultMaxSteps ??
        DEFAULT_USER_AGENT_MAX_STEPS,
      hostedModel: options.hostedModel,
      resolveModelId: options.resolveModelId,
      resolveProvider: options.resolveProvider,
      resolveModelThinking: options.resolveModelThinking,
      onRequestedProjectId: (projectId, projectSlug) =>
        applyRequestedProjectId(scopedOptions, projectId, projectSlug),
      onRuntimeConfig: (runtimeConfig) => {
        options.logger.info("Starting child fork", {
          conversationId: scopedOptions.context.conversationId,
          parentRunId: scopedOptions.context.parentRunId,
          description: runtimeConfig.description,
          kind: "invoke_agent",
          model: runtimeConfig.forkModel,
          maxSteps: runtimeConfig.maxSteps,
          requestedTools: runtimeConfig.requestedTools?.length,
        });
      },
      prepareToolAssembly: ({ runtimeConfig, requestedTools, abortSignal }) =>
        prepareForkToolAssembly(scopedOptions, config, {
          childAgentId: runtimeOptions.childAgentId,
          childConfig: runtimeOptions.childConfig,
          provider: runtimeConfig.provider,
          forkModel: runtimeConfig.forkModel,
          hostedModel: runtimeConfig.hostedModel,
          effectivePrompt: runtimeConfig.effectivePrompt,
          requestedTools,
          abortSignal,
          durableChildRun: runtimeOptions.durableChildRun,
        }),
      resolveProviderOptions: options.resolveProviderOptions,
      resolveReasoning: options.resolveReasoning,
      forkContext: scopedOptions.context,
      parentConversationId: scopedOptions.context.conversationId,
      parentMessageId: scopedOptions.context.parentMessageId,
      trustedInvocationContext: scopedOptions.context.veryfrontInvocationContext,
      inputAlreadyHasInvocationContext: true,
      ...(runtimeOptions.childConfig
        ? {
          buildInstructions: () => {
            const baseInstructions = buildHostedChildForkInstructions({
              ...scopedOptions.context,
              availableSkillIds: runtimeOptions.childConfig?.availableSkillIds,
              skillLoaderToolName: resolveHostedRuntimeSkillLoaderToolName(
                runtimeOptions.childConfig?.toolNames,
              ),
            });
            const childSystem = runtimeOptions.childConfig?.system;
            if (childSystem === undefined) {
              return baseInstructions;
            }
            if (typeof childSystem === "string") {
              return childSystem ? `${childSystem}\n\n${baseInstructions}` : baseInstructions;
            }
            return [
              ...childSystem,
              { role: "system", content: baseInstructions },
            ];
          },
        }
        : {}),
      abortSignal: execution.abortSignal,
      durableChildRun: runtimeOptions.durableChildRun,
      conversationId: scopedOptions.context.conversationId,
      parentRunId: scopedOptions.context.parentRunId,
      kind: "invoke_agent",
      onSettled: runtimeOptions.onSettled,
      logger: options.logger,
      pendingToolLogWriter: options.logger,
      writeLog: (entry) => {
        if (!masksErrors || !Object.hasOwn(entry.context, "error")) {
          writeHostedChildExecutionLog(entry);
          return;
        }
        writeHostedChildExecutionLog({
          ...entry,
          context: {
            ...entry.context,
            error: filterOutputPII(childErrorMessage(entry.context.error)),
          },
        });
      },
      // The child's calls follow the account rules of the run that delegates to it.
      startRuntime: (startInput) =>
        (options.startRuntime ?? startHostedChildForkRuntimeWithHostTools)(
          inheritAccountApprovalRules(startInput, execution.requestToolApproval),
        ),
      shouldRethrowError: options.shouldRethrowError,
      instrumentation,
      sourceIntegrationPolicy: execution.sourceIntegrationPolicy,
    });
  } finally {
    revokeChildInference();
  }
}

function getToolCallId(executionContext?: ToolExecutionContext): string {
  return typeof executionContext?.toolCallId === "string" && executionContext.toolCallId.length > 0
    ? executionContext.toolCallId
    : `invoke_agent-${crypto.randomUUID()}`;
}

function getAbortSignal(executionContext?: ToolExecutionContext): AbortSignal | undefined {
  const signal = readSignal(executionContext);
  return signal instanceof AbortSignal ? signal : undefined;
}

function applyChildAgentExecutionConfig(
  input: DefaultHostedInvokeAgentInput,
  childConfig: DefaultHostedChildAgentExecutionConfig | undefined,
): DefaultHostedInvokeAgentInput {
  if (!childConfig) {
    return input;
  }

  // The resolved child selector and explicit denials are authorization
  // ceilings: a parent-supplied tool list in `invoke_agent` can only narrow
  // the child's configured capabilities.
  const deniedToolNames = childConfig.deniedToolNames;
  const allowedToolNames = childConfig.toolNames === undefined
    ? undefined
    : new Set(childConfig.toolNames);
  // Alias candidates survive until the assembled catalog can establish their
  // provenance. Final selection intersects the resolved child and parent lists.
  // Both names of a renamed platform tool name one tool. A child selector for
  // either name keeps a request for it as a candidate, and the final selection
  // admits only the platform tool. A denial of either name drops a request made
  // under the reserved platform name. A request under a bare name may be a
  // project tool, so only its exact name is matched here and the assembled
  // catalog decides the rest.
  const requestedTools = input.tools?.filter((requestedName) => {
    const names = withRenamedPlatformToolNames([requestedName]);
    const deniableNames = isReservedPlatformToolName(requestedName) && names.length > 1
      ? names.concat(names.map(platformMcpLegacyName))
      : [requestedName];
    return !deniableNames.some((toolName) => deniedToolNames?.includes(toolName) === true) &&
      (allowedToolNames === undefined || names.some((toolName) =>
        allowedToolNames.has(toolName) ||
        allowedToolNames.has(platformMcpLegacyName(toolName)) ||
        (!toolName.includes("__") && allowedToolNames.has(`veryfront__${toolName}`))
      ));
  });

  return {
    ...input,
    ...(input.model === undefined && childConfig.model ? { model: childConfig.model } : {}),
    ...(input.temperature === undefined && childConfig.temperature !== undefined
      ? { temperature: childConfig.temperature }
      : {}),
    ...(input.max_steps === undefined && childConfig.maxSteps !== undefined
      ? { max_steps: childConfig.maxSteps }
      : {}),
    ...(input.thinking === undefined && childConfig.thinking !== undefined
      ? { thinking: childConfig.thinking }
      : {}),
    ...(requestedTools === undefined
      ? (childConfig.toolNames !== undefined ? { tools: childConfig.toolNames } : {})
      : { tools: requestedTools }),
  };
}

/** Test-only helpers for fixed-target hosted delegation behavior. */
export const defaultHostedInvokeAgentToolInternals = {
  applyChildAgentExecutionConfig,
  withoutProviderOnlyForkTools,
  withoutUnavailableOptionalStudioRequestedTools,
  withoutDeniedForkTools,
  forkExcludedToolNames,
};

/** Execute default hosted invoke agent tool. */
export async function executeDefaultHostedInvokeAgentTool<
  TContext extends DefaultHostedInvokeAgentContext,
>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
  input: DefaultHostedInvokeAgentInput,
  childAgentId: string,
  executionContext?: ToolExecutionContext,
): Promise<DefaultHostedInvokeAgentToolResult> {
  return await executeDefaultHostedInvokeAgentToolWithCapability(
    options,
    input,
    childAgentId,
    executionContext,
    options.runEventWriterCapability ?? getActiveHostedRunEventWriterCapability(),
  );
}

function withMaskedAnswer<TLocalResult extends ChildRunExecutionResult>(
  success: HostedDurableChildSuccess<TLocalResult>,
): HostedDurableChildSuccess<TLocalResult> {
  const { fullResultText } = success.snapshot;
  if (typeof fullResultText !== "string") return success;
  return {
    ...success,
    snapshot: { ...success.snapshot, fullResultText: maskAnswer(fullResultText) },
  };
}

/** The answer of a sub-agent can be JSON. Keep it valid where that is possible. */
function maskAnswer(text: string): string {
  try {
    return filterOutputPII(text, true);
  } catch {
    // JSON with a card number as a number cannot be masked and stay valid.
    return filterOutputPII(text);
  }
}

function childErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function replaceChildErrorMessage(error: unknown, filtered: string): Error | DOMException {
  if (isChildRunAbortError(error)) return new DOMException(filtered, "AbortError");

  const registered = snapshotVeryfrontError(error);
  if (!registered) return new Error(filtered);

  return new VeryfrontError(filtered, {
    slug: registered.slug,
    category: registered.category,
    status: registered.status,
    title: filterOutputPII(registered.title),
    exitCode: registered.exitCode,
  });
}

async function executeDefaultHostedInvokeAgentToolWithCapability<
  TContext extends DefaultHostedInvokeAgentContext,
>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
  input: DefaultHostedInvokeAgentInput,
  childAgentId: string,
  executionContext: ToolExecutionContext | undefined,
  runEventWriterCapability: HostedRunEventWriterCapability | undefined,
): Promise<DefaultHostedInvokeAgentToolResult> {
  return await runWithHostedRunEventWriterCapability(undefined, async () => {
    let executionSnapshot: ChildRunExecutionSnapshot | null = null;
    const config = options.getConfig();
    const toolCallId = getToolCallId(executionContext);
    const abortSignal = getAbortSignal(executionContext);
    const requestedProjectReference = input.project_reference;
    let targetProjectId = options.context.projectId;
    let resolvedInput = input;
    if (requestedProjectReference) {
      const resolver = options.resolveProjectReference ?? resolveHostedProjectReference;
      const resolution = await resolver({
        projectReference: requestedProjectReference,
        authToken: options.context.authToken,
        apiUrl: config.apiUrl,
        abortSignal,
      });
      const resolvedProject = requireConfirmedHostedProjectReference(
        resolution,
        requestedProjectReference,
      );
      targetProjectId = resolvedProject.projectId;
      await applyRequestedProjectId(options, targetProjectId, resolvedProject.projectSlug);
      resolvedInput = {
        ...input,
        project_reference: undefined,
      };
    }
    let childConfig: DefaultHostedChildAgentExecutionConfig | undefined;
    let forkInput = resolvedInput;
    // A project dispatch probe and an inherited execution must use the same
    // definition and authorization ceilings for this invocation.
    const loadChildExecution = async (): Promise<
      { terminalErrorCode: string; terminalErrorMessage: string } | null
    > => {
      try {
        childConfig = await options.resolveChildAgentExecutionConfig?.(
          childAgentId,
          targetProjectId,
          { abortSignal },
        );
      } catch (error) {
        // A missing or unreadable target agent is reported to the parent as a
        // terminal child failure; the child never runs without its definition.
        if (!(error instanceof HostedChildAgentResolutionError)) throw error;
        return { terminalErrorCode: error.code, terminalErrorMessage: error.message };
      }
      if (
        resolvedInput.model !== undefined &&
        !isHostedChildModelAllowed(
          childConfig?.allowedModels,
          resolvedInput.model,
          options.resolveModelId,
        )
      ) {
        return {
          terminalErrorCode: hostedChildAgentResolutionErrorCodes.modelNotAllowed,
          terminalErrorMessage:
            `Agent "${childAgentId}" does not allow model "${resolvedInput.model}". ` +
            `Allowed models: ${childConfig?.allowedModels?.join(", ")}. No child agent was run.`,
        };
      }
      forkInput = applyChildAgentExecutionConfig(resolvedInput, childConfig);
      return null;
    };
    let resolution: ReturnType<typeof loadChildExecution> | undefined;
    const resolveChildExecution = () => resolution ??= loadChildExecution();
    const callerMasksStreams = readStreamMasking(options.inheritedSecurity) === true;
    const masksLocalErrors = () => readStreamMasking(childConfig?.security) ?? callerMasksStreams;
    const maskErrorMessage = (message: string, enabled: boolean) =>
      enabled ? filterOutputPII(message) : message;
    const maskCallerError = (message: string) =>
      maskErrorMessage(message, callerMasksStreams || masksLocalErrors());
    function maskTerminalError<T extends { terminalErrorMessage?: string | null }>(
      state: T,
      filter: (message: string) => string,
    ): T {
      const { terminalErrorMessage } = state;
      return typeof terminalErrorMessage === "string"
        ? { ...state, terminalErrorMessage: filter(terminalErrorMessage) }
        : state;
    }
    const sourceIntegrationPolicy = getRuntimeSourceIntegrationPolicyFromContext(executionContext);
    const durableInvokeRecorder = createHostedDurableChildInvokeTraceRecorder({
      traceBase: {
        conversationId: options.context.conversationId,
        projectId: options.context.projectId,
        runId: options.context.parentRunId,
        toolCallId,
        childAgentId,
      },
      executionFailedCode: "INVOKE_AGENT_FAILED",
      setTraceAttributes: options.setTraceAttributes,
    });

    const executeLocalInvoke = (runtimeOptions: HostedDurableChildExecutionOptions = {}) => {
      const childRunEventWriterCapability = getActiveHostedRunEventWriterCapability() ??
        runEventWriterCapability;
      return runWithHostedRunEventWriterCapability(
        undefined,
        () =>
          executeForkTask(
            options,
            forkInput,
            {
              toolCallId,
              abortSignal: runtimeOptions.abortSignal ?? abortSignal,
              sourceIntegrationPolicy,
              requestToolApproval: executionContext?.requestToolApproval,
            },
            {
              childAgentId,
              childConfig,
              onSettled: (snapshot) => {
                executionSnapshot = snapshot;
              },
              durableChildRun: runtimeOptions.durableChildRun,
              runEventWriterCapability: childRunEventWriterCapability,
            },
          ),
      );
    };

    durableInvokeRecorder.annotate();

    const runLocally = !options.context.conversationId && !options.requireDurableInvokeAgent;
    try {
      // Only a conversation-owned child has a durable run record.
      if (runLocally) {
        const resolutionFailure = await resolveChildExecution();
        if (resolutionFailure) {
          return buildHostedDurableChildInvokeFailureResult(
            maskTerminalError(resolutionFailure, maskCallerError),
          );
        }
        return await executeHostedLocalChildInvoke({
          forkInput,
          abortSignal,
          traceRecorder: durableInvokeRecorder,
          execute: executeLocalInvoke,
          getExecutionSnapshot: () => executionSnapshot,
          resultMode: input.result_mode,
          filterErrorMessage: callerMasksStreams || masksLocalErrors()
            ? filterOutputPII
            : undefined,
        });
      }

      return await executeHostedDurableChildFork<
        HostedDurableChildInvokeResult,
        ChildRunExecutionResult
      >({
        authToken: options.context.authToken,
        apiUrl: config.apiUrl,
        ...(runEventWriterCapability ? { runEventWriterCapability } : {}),
        forkInput,
        executionOptions: {
          toolCallId,
          abortSignal,
        },
        childAgentId,
        runProjectId: targetProjectId,
        parentConversationId: options.context.conversationId,
        parentRunId: options.context.parentRunId,
        rootRunId: options.context.rootRunId,
        parentMessageId: options.context.parentMessageId,
        trustedInvocationContext: options.context.veryfrontInvocationContext,
        getProjectId: () => options.context.projectId,
        getRuntimeTargetKind: () => options.context.runtimeTargetKind,
        getRuntimeTargetEnvironmentId: () => options.context.runtimeTargetEnvironmentId,
        getBranchId: () => options.context.branchId,
        getContextModel: () => options.context.model,
        defaultModel: options.defaultModel ?? DEFAULT_USER_AGENT_MODEL,
        resolveModelId: options.resolveModelId,
        resolveProvider: options.resolveProvider,
        onRequestedProjectId: (projectId, projectSlug) =>
          applyRequestedProjectId(options, projectId, projectSlug),
        publishParentRunEvents: options.context.publishParentRunEvents,
        contextUnavailableMessage: "invoke_agent requires durable conversation context.",
        setupFailedCode: DURABLE_INVOKE_SETUP_FAILED,
        executionFailedCode: "INVOKE_AGENT_FAILED",
        prepareAdmittedExecution: async () => (await resolveChildExecution()) ?? { forkInput },
        executeLocal: executeLocalInvoke,
        getExecutionSnapshot: () => executionSnapshot,
        getErrorMessageFilters: () => {
          const childMasksErrors = masksLocalErrors();
          return {
            filterPersistedErrorMessage: childMasksErrors ? filterOutputPII : undefined,
            filterReportedErrorMessage: callerMasksStreams || childMasksErrors
              ? filterOutputPII
              : undefined,
          };
        },
        buildContextUnavailableResult: (message) => {
          durableInvokeRecorder.annotate({
            status: "failed",
            terminalErrorCode: DURABLE_INVOKE_CONTEXT_UNAVAILABLE,
            terminalErrorMessage: message,
          });

          return buildHostedDurableChildInvokeFailureResult({
            terminalErrorCode: DURABLE_INVOKE_CONTEXT_UNAVAILABLE,
            terminalErrorMessage: message,
          });
        },
        buildSetupFailureResult: (failure) =>
          durableInvokeRecorder.recordSetupFailure(maskTerminalError(failure, maskCallerError)),
        buildTerminalFailureResult: (failure) =>
          durableInvokeRecorder.recordTerminalFailure(maskTerminalError(failure, maskCallerError)),
        buildReplayedFailureResult: (failure) =>
          durableInvokeRecorder.recordTerminalFailure(
            maskTerminalError(failure, (message) => {
              if (callerMasksStreams && isTruncatedHostedChildErrorMessage(message)) {
                return failure.status === "cancelled"
                  ? "Child run cancelled (error details omitted)"
                  : "Child run failed (error details omitted)";
              }
              return maskCallerError(message);
            }),
          ),
        buildSuccessResult: (success) =>
          durableInvokeRecorder.recordSuccess(success, { resultMode: input.result_mode }),
        // This answer comes from another run, which may not have masked it.
        buildReplayedSuccessResult: (success) =>
          durableInvokeRecorder.recordSuccess(
            callerMasksStreams ? withMaskedAnswer(success) : success,
            { resultMode: input.result_mode },
          ),
        runtime: {
          bootstrapChildRun: (bootstrap) =>
            bootstrapHostedChildRunWithSelection(bootstrap, {
              signal: abortSignal,
              overrides: resolvedInput,
              filterStreamedPII: callerMasksStreams,
              publishParentRunEvents: options.context.publishParentRunEvents,
              onAdmitted: () => {
                if (!callerMasksStreams) return;
                warnAboutAgentSecurityOnce(
                  childAgentId,
                  "runs as its own project run. Older framework versions ignore inherited streaming " +
                    "masking. To mask its stream on those versions, set " +
                    "security.output.filterStreamedPII to true in this sub-agent.",
                  targetProjectId ?? undefined,
                );
              },
              resolveTools: async () => {
                const failure = await resolveChildExecution();
                if (failure || !childConfig || childConfig.localHostTools) return undefined;
                return {
                  names: forkInput.tools,
                  defaultMaxSteps: childConfig.maxSteps ?? options.defaultMaxSteps ??
                    DEFAULT_USER_AGENT_MAX_STEPS,
                  excluded: [
                    ...childConfig.deniedToolNames ?? [],
                    ...childConfig.providerOnlyToolNames ?? [],
                  ],
                };
              },
            }),
          runLifecycle: runHostedChildExecutionLifecycle,
          shouldSkipTerminalPersistence: shouldSkipHostedChildTerminalPersistence,
        },
        bootstrap: {
          runBootstrap: async (operation) => {
            let failure: { original: unknown; traced: Error | DOMException } | undefined;
            try {
              return await options.trace("invoke_agent.durableChildSetup", async () => {
                options.setTraceAttributes({
                  "conversation.id": options.context.conversationId,
                  "run.id": options.context.parentRunId,
                  "tool.call.id": toolCallId,
                });
                try {
                  return await operation();
                } catch (error) {
                  if (!callerMasksStreams && !masksLocalErrors()) throw error;
                  const message = childErrorMessage(error);
                  const filtered = maskCallerError(message);
                  if (filtered === message) throw error;
                  const traced = replaceChildErrorMessage(error, filtered);
                  failure = { original: error, traced };
                  throw traced;
                }
              });
            } catch (error) {
              // Setup uses the original error to recover the admitted child identifiers.
              throw failure && error === failure.traced ? failure.original : error;
            }
          },
          onBootstrapStart: (bootstrapContext) => {
            options.logger.info("Bootstrapping durable child run", {
              parentConversationId: bootstrapContext.parentConversationId,
              parentRunId: bootstrapContext.parentRunId,
              toolCallId,
              childAgentId,
              description: input.description,
            });
          },
          onBootstrapComplete: (bootstrapContext) => {
            options.logger.info("Durable child bootstrap complete", {
              parentConversationId: bootstrapContext.parentConversationId,
              childConversationId: bootstrapContext.identifiers.childConversationId,
              childRunId: bootstrapContext.identifiers.childRunId,
              childMessageId: bootstrapContext.identifiers.childMessageId,
              toolCallId,
            });
          },
          onBootstrapError: ({ error, parentConversationId }) => {
            options.logger.warn("Durable child-run persistence failed", {
              parentConversationId,
              toolCallId,
              error: maskCallerError(childErrorMessage(error)),
            });
          },
        },
        onLifecycleError: (error) => {
          options.logger.warn("Durable child lifecycle adapter failed", {
            toolCallId,
            error: maskCallerError(childErrorMessage(error)),
          });
        },
        onLifecycleFinalized: ({ identifiers, status }) =>
          options.trace("invoke_agent.durableChildFinalize", async () => {
            options.setTraceAttributes({
              "child.conversation.id": identifiers.childConversationId,
              "child.run.id": identifiers.childRunId,
              "child.message.id": identifiers.childMessageId,
              "agent.run.final_status": status,
            });
          }),
      });
    } catch (error) {
      const message = childErrorMessage(error);
      const filtered = maskCallerError(message);
      if (!runLocally) durableInvokeRecorder.recordLocalFailure(filtered);
      if (filtered === message) throw error;
      throw replaceChildErrorMessage(error, filtered);
    }
  });
}

/** Create default hosted invoke agent tool. */
export function createDefaultHostedInvokeAgentTool<
  TContext extends DefaultHostedInvokeAgentContext,
>(
  options: DefaultHostedInvokeAgentToolOptions<TContext>,
) {
  const runEventWriterCapability = options.runEventWriterCapability ??
    getActiveHostedRunEventWriterCapability();
  return createHostedChildInvokeTool<
    DefaultHostedInvokeAgentToolCallInput,
    DefaultHostedInvokeAgentToolResult
  >({
    inputSchema: defaultHostedInvokeAgentInputSchema,
    additionalDescriptionParts: [
      "agent_id is required. Use it to target a specific built-in or custom child agent.",
      'result_mode defaults to "summary"; "structured" extracts contract ids from a bounded 128,000-character head-and-tail window; use "full" only when exact delegated output is required.',
    ],
    buildFailureResult: buildHostedDurableChildInvokeFailureResult,
    decorateResult: withRootOwnedChildResultHint,
    execute: (callInput, executionOptions) => {
      const input = withResolvedHostedChildForkDescription(callInput);
      return executeDefaultHostedInvokeAgentToolWithCapability(
        options,
        input,
        resolveChildAgentId(options, input),
        executionOptions,
        runEventWriterCapability,
      );
    },
  });
}
