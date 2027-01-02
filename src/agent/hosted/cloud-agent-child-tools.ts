import {
  type AgentSecurityConfig,
  withCallerStreamMasking,
} from "#veryfront/agent/agent-security-config.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import { hasExplicitHostedToolName } from "#veryfront/agent/hosted/runtime-request-config.ts";
import { inheritHostedChildInferenceAuthority } from "./inference-credential.ts";
/**
 * Hosted child tool assembly — MCP server resolution, delegation binding,
 * invoke-agent tool, and project steering/skill accessors for the cloud agent service.
 */
import { createAgentServiceSandboxTools } from "#veryfront/sandbox/agent-service-tools.ts";
import {
  createToolsFromRemoteDefinitions,
  type HostToolSet,
  isToolVisibleTo,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { isSkillInfrastructureToolId } from "#veryfront/skill/types.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { parseProviderError } from "../../chat/provider-errors.ts";
import {
  getVeryfrontCloudProviderFromModelId,
  resolveVeryfrontCloudModelId,
  resolveVeryfrontCloudModelThinking,
  resolveVeryfrontCloudReasoningOption,
  resolveVeryfrontCloudThinkingProviderOptions,
} from "../../provider/veryfront-cloud/model-catalog.ts";
import { filterAgentTraceAttributes } from "./trace-attributes.ts";
import {
  type AgentServiceMcpServerConfig,
  defaultAgentServiceMcpServers,
} from "../service/mcp-server-config.ts";
import type { AgentMcpToolPolicy } from "../types.ts";
import { mergeMcpToolApproval, mergeMcpToolApprovalPolicy } from "../mcp-tool-policy.ts";
import type { RuntimeLoadSkillToolContext } from "../runtime/load-skill-tool.ts";
import type { RuntimeProjectSteeringLookup } from "../runtime/project-skill-catalog.ts";
import {
  resolveRuntimeSkillSelectorForAgent,
  type RuntimeSkillDefinition,
} from "../runtime/skill-metadata.ts";
import type { ResolvedSkillSelectorSnapshot } from "#veryfront/skill/selector.ts";
import {
  applyClosedRuntimeToolSelector,
  type RuntimeAgentMarkdownDefinition,
} from "../runtime/agent-definition.ts";
import { buildAgentDelegateTools } from "../runtime/agent-delegation.ts";
import {
  CANONICAL_FORM_INPUT_TOOL_ID,
  CANONICAL_LOAD_SKILL_TOOL_ID,
  FORM_INPUT_TOOL_ID,
  isLoadSkillToolName,
  LOAD_SKILL_TOOL_ID,
} from "../platform-tool-names.ts";
import {
  buildVeryfrontCloudRuntimeInstructions,
  resolveHostedRuntimeSkillLoaderToolName,
} from "./cloud-runtime-system-messages.ts";
import { createDefaultHostedInvokeAgentTool } from "./default-invoke-agent-tool.ts";
import {
  fetchHostedProjectAgentDefinition,
  type HostedProjectAgentDefinition,
} from "./project-agent-definition-resolver.ts";
import type { RuntimeClientProfile } from "../runtime/client-profile.ts";
import type {
  DefaultHostedChildAgentExecutionConfig,
  DefaultHostedInvokeAgentConfig,
  DefaultHostedInvokeAgentContext,
} from "./default-invoke-agent-tool.ts";
import type { HostedChildRunIdentifiers } from "./child-status.ts";
import { fetchDefaultHostedProjectSteering } from "./default-project-steering-refresh.ts";
import type { HostedProjectSkillIdsContext } from "./project-steering-adapter.ts";
import { createLiveStudioMcpTools } from "../project/live-studio-mcp-tools.ts";
import {
  getProjectAgentRuntime,
  getProjectSteering,
  getRemoteToolSourceFactory,
  type NodeVeryfrontCloudAgentServiceContext,
  resolveAgentConfig,
} from "./cloud-agent-config.ts";

const HOSTED_CHILD_LOCAL_SKILL_TOOL_NAMES = new Set([
  "execute_skill_script",
  "veryfront__execute_skill_script",
  LOAD_SKILL_TOOL_ID,
  CANONICAL_LOAD_SKILL_TOOL_ID,
  "load_skill_reference",
  "veryfront__load_skill_reference",
]);
const HOSTED_CHILD_PARENT_CONTROL_TOOL_NAMES = new Set([
  "invoke_agent",
  "veryfront__invoke_agent",
  FORM_INPUT_TOOL_ID,
  CANONICAL_FORM_INPUT_TOOL_ID,
]);

function resolveHostedChildSkillLoaderToolName(
  agentConfig: RuntimeAgentMarkdownDefinition,
  deniedToolNames: ReadonlySet<string>,
): string | undefined {
  if (
    (deniedToolNames.has(LOAD_SKILL_TOOL_ID) ||
      deniedToolNames.has(CANONICAL_LOAD_SKILL_TOOL_ID)) &&
    !((hasExplicitHostedToolName(agentConfig, LOAD_SKILL_TOOL_ID) &&
      !deniedToolNames.has(LOAD_SKILL_TOOL_ID)) ||
      (hasExplicitHostedToolName(agentConfig, CANONICAL_LOAD_SKILL_TOOL_ID) &&
        !deniedToolNames.has(CANONICAL_LOAD_SKILL_TOOL_ID)))
  ) {
    return undefined;
  }
  return hasExplicitHostedToolName(agentConfig, CANONICAL_LOAD_SKILL_TOOL_ID) &&
      !deniedToolNames.has(CANONICAL_LOAD_SKILL_TOOL_ID)
    ? CANONICAL_LOAD_SKILL_TOOL_ID
    : LOAD_SKILL_TOOL_ID;
}

function isHostedChildSkillLoaderExposed(
  childConfig: Pick<
    DefaultHostedChildAgentExecutionConfig,
    "toolNames" | "deniedToolNames"
  >,
): boolean {
  return childConfig.toolNames === undefined
    ? childConfig.deniedToolNames?.some(isLoadSkillToolName) !== true
    : childConfig.toolNames.some(isLoadSkillToolName);
}

/**
 * Task context carried through a hosted child agent run. Combines the invoke-agent
 * base context with skill/tool availability fields.
 */
export type ChildRunContext =
  & DefaultHostedInvokeAgentContext
  & Pick<
    RuntimeLoadSkillToolContext,
    | "agentId"
    | "availableSkillIds"
    | "skillSelectorPolicy"
    | "skillSourcePaths"
    | "loadedSkillResponses"
    | "loadedSkillReferenceResponses"
  >
  & {
    clientProfile?: RuntimeClientProfile | null;
    /**
     * The project this deployment's locally discovered agents belong to. It is
     * captured before any `project_reference` switch mutates `projectId`, and
     * child contexts inherit it, so a same-ID agent in another project never
     * resolves to this deployment's local definition, tools, or credentials.
     */
    deploymentProjectId?: string | null;
  };

/**
 * Resolves the effective MCP server list by intersecting service-level options
 * with optional per-agent overrides.
 */
export function resolveMcpServers(
  options: {
    mcpServers?: readonly AgentServiceMcpServerConfig[];
    createRemoteToolSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  },
  agentConfig?: Pick<RuntimeAgentMarkdownDefinition, "mcpServers" | "tools">,
): readonly AgentServiceMcpServerConfig[] {
  // MCP servers are callable tool sources; the closed selector connects none.
  if (agentConfig?.tools === false) return [];
  // A deployment-owned transport is a privileged capability. When present,
  // omitting mcpServers locks the service to first-party defaults as its
  // authority ceiling, so tenant configuration cannot bind that transport to
  // arbitrary endpoints.
  const serviceMcpServers = options.mcpServers ??
    (options.createRemoteToolSource === undefined ? undefined : defaultAgentServiceMcpServers());

  if (serviceMcpServers !== undefined) {
    if (agentConfig?.mcpServers === undefined) {
      return serviceMcpServers;
    }
    return agentConfig.mcpServers.flatMap((agentServer) => {
      const hostServer = serviceMcpServers.find((server) =>
        server.kind === agentServer.kind && server.id === agentServer.id
      );
      if (!hostServer) {
        return [];
      }
      const toolPolicy = mergeMcpToolPolicies(hostServer.toolPolicy, agentServer.toolPolicy);
      const required =
        hostServer.kind === "veryfront-studio" && agentServer.kind === "veryfront-studio"
          ? hostServer.required === true || agentServer.required === true
            ? true
            : agentServer.required ?? hostServer.required
          : undefined;
      return [{
        ...hostServer,
        ...(required === undefined ? {} : { required }),
        ...(toolPolicy === undefined ? {} : { toolPolicy }),
      }];
    });
  }

  if (agentConfig?.mcpServers !== undefined) {
    return agentConfig.mcpServers;
  }
  return defaultAgentServiceMcpServers();
}

function mergeMcpToolPolicies(
  hostPolicy: AgentMcpToolPolicy | undefined,
  agentPolicy: AgentMcpToolPolicy | undefined,
): AgentMcpToolPolicy | undefined {
  if (hostPolicy === undefined) {
    return agentPolicy;
  }
  if (agentPolicy === undefined) {
    return hostPolicy;
  }

  const allow = hostPolicy.allow === undefined
    ? agentPolicy.allow
    : agentPolicy.allow === undefined
    ? hostPolicy.allow
    : hostPolicy.allow.filter((toolName) => agentPolicy.allow?.includes(toolName));
  const deny = [
    ...new Set([
      ...(hostPolicy.deny ?? []),
      ...(agentPolicy.deny ?? []),
    ]),
  ];
  // Approval only ever tightens: a call either layer gates waits, under both layers' approvers.
  const approval = mergeMcpToolApproval(hostPolicy.approval, agentPolicy.approval);
  const approvalPolicy = mergeMcpToolApprovalPolicy(
    hostPolicy.approvalPolicy,
    agentPolicy.approvalPolicy,
  );

  return {
    ...(allow === undefined ? {} : { allow }),
    ...(deny.length === 0 ? {} : { deny }),
    ...(approval === undefined ? {} : { approval }),
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
  };
}

/**
 * Returns the set of host tools visible to the given agent scope, excluding
 * shared skill infrastructure tools (load_skill_reference, execute_skill_script).
 */
export function getDiscoveredHostTools(scope?: { agentId?: string }): HostToolSet {
  // Without an agent identity, this remains the project-level host tool spread
  // and matches MCP tools/list: project-level callers see only unowned tools.
  // Hosted per-agent runs pass their task context identity so owned colocated
  // tools are available to their owner and hidden from other agents.
  // Shared skill tools use local registry and filesystem state. Hosted runs
  // instead add the request-scoped load_skill tool below; its optional file
  // input reads references with project, branch, auth, and owner context.
  // Hosted runs do not execute skill scripts directly.
  return Object.fromEntries(
    [...toolRegistry.getAll()]
      .filter(([toolId, registryTool]) =>
        !isSkillInfrastructureToolId(toolId) && isToolVisibleTo(registryTool, scope)
      )
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

/** Fetches the project instructions for the given agent id and lookup context. */
export function getProjectInstructions(
  context: NodeVeryfrontCloudAgentServiceContext,
  lookup: RuntimeProjectSteeringLookup,
  agentId?: string,
): Promise<string> {
  return context.trace("chat.getProjectInstructions", async () => {
    return await getProjectSteering(context, agentId).getProjectInstructions(lookup);
  });
}

/** Fetches the resolved skill definitions for the given agent id and lookup context. */
export function getSkillsConfig(
  context: NodeVeryfrontCloudAgentServiceContext,
  lookup: RuntimeProjectSteeringLookup,
  agentId?: string,
): Promise<RuntimeSkillDefinition[]> {
  return context.trace("chat.getSkillsConfig", async () => {
    return await getProjectSteering(context, agentId).getSkillsConfig(lookup);
  });
}

/** Creates the load_skill tool scoped to the given tool context. */
export function createLoadSkillTool(
  context: NodeVeryfrontCloudAgentServiceContext,
  toolContext: RuntimeLoadSkillToolContext,
) {
  return getProjectSteering(context, toolContext.agentId).createLoadSkillTool(toolContext);
}

/** Refreshes the project skill ids for the given skill context. */
export async function refreshProjectSkillIds(
  context: NodeVeryfrontCloudAgentServiceContext,
  skillContext: HostedProjectSkillIdsContext,
): Promise<void> {
  await getProjectSteering(context, skillContext.agentId).refreshProjectSkillIds(skillContext);
}

/** Sets filtered trace attributes on the active span. */
export function setFilteredTraceAttributes(
  context: NodeVeryfrontCloudAgentServiceContext,
  attributes: Record<string, unknown>,
): void {
  context.infrastructure.setActiveSpanAttributes(filterAgentTraceAttributes(attributes));
}

function getInvokeAgentConfig(
  context: NodeVeryfrontCloudAgentServiceContext,
): DefaultHostedInvokeAgentConfig {
  const config = context.infrastructure.getConfig();

  return {
    apiUrl: config.VERYFRONT_API_URL,
    apiMcpUrl: config.VERYFRONT_MCP_URL,
    studioMcpUrl: config.VERYFRONT_STUDIO_MCP_URL,
    mcpServers: resolveMcpServers(context.options),
  };
}

function shouldRethrowInvokeAgentError(error: unknown): boolean {
  return parseProviderError(error).code === "INSUFFICIENT_CREDITS";
}

/** Resolves the effective tool name allowlist for a hosted child agent run. */
export function resolveHostedChildToolNames(
  agentConfig: RuntimeAgentMarkdownDefinition,
  skillSelectorSnapshot?: Pick<
    ResolvedSkillSelectorSnapshot<RuntimeSkillDefinition>,
    "allowedSkillIds"
  >,
): string[] | undefined {
  if (agentConfig.tools === true) {
    if (agentConfig.deniedTools?.length) return [];
    return undefined;
  }

  if (agentConfig.tools === false) {
    const deniedToolNames = new Set(agentConfig.deniedTools ?? []);
    return (agentConfig.providerTools ?? []).filter((name) => !deniedToolNames.has(name));
  }

  const deniedToolNames = new Set(agentConfig.deniedTools ?? []);
  const hasAuthorizedSkills = skillSelectorSnapshot === undefined ||
    skillSelectorSnapshot.allowedSkillIds.length > 0;
  return [
    ...new Set([
      ...(agentConfig.tools ?? []).filter((toolName) =>
        !HOSTED_CHILD_LOCAL_SKILL_TOOL_NAMES.has(toolName) &&
        !HOSTED_CHILD_PARENT_CONTROL_TOOL_NAMES.has(toolName)
      ),
      ...(agentConfig.providerTools ?? []),
      ...(agentConfig.delegates ?? []).map((id) => `agent_${id}`),
      ...(hasAuthorizedSkills
        ? [resolveHostedChildSkillLoaderToolName(agentConfig, deniedToolNames)].filter(
          (toolName): toolName is string => toolName !== undefined,
        )
        : []),
    ]),
  ].filter((toolName) => !deniedToolNames.has(toolName));
}

/** Builds host tools for a configured hosted child run. */
export function buildHostedChildGlobalTools(
  context: NodeVeryfrontCloudAgentServiceContext,
  input: {
    childAgentId: string;
    childConfig?: DefaultHostedChildAgentExecutionConfig;
    childToolContext: ChildRunContext;
  },
): HostToolSet {
  const exposeLoadSkill = !input.childConfig ||
    ((input.childConfig.availableSkillIds?.length ?? 0) > 0 &&
      isHostedChildSkillLoaderExposed(input.childConfig));
  const exposeLegacyLoader = exposeLoadSkill &&
    (input.childConfig?.toolNames === undefined ||
      input.childConfig.toolNames.includes(LOAD_SKILL_TOOL_ID));
  const exposeCanonicalLoader = exposeLoadSkill &&
    input.childConfig?.toolNames?.includes(CANONICAL_LOAD_SKILL_TOOL_ID) === true;
  const loadSkillTools: HostToolSet = {};
  if (exposeLegacyLoader || exposeCanonicalLoader) {
    const loadSkillTool = markTrustedHostToolProvenance(
      createLoadSkillTool(context, input.childToolContext),
    );
    if (exposeLegacyLoader) loadSkillTools[LOAD_SKILL_TOOL_ID] = loadSkillTool;
    if (exposeCanonicalLoader) loadSkillTools[CANONICAL_LOAD_SKILL_TOOL_ID] = loadSkillTool;
  }

  return {
    // Local tools run this deployment's project code and credentials; only a
    // child agent this deployment discovered itself receives them. An agent
    // read from the API (another project, or a saved agent this deployment
    // does not ship) never does.
    ...(input.childConfig?.localHostTools === true
      ? getDiscoveredHostTools({ agentId: input.childAgentId })
      : {}),
    // An undefined selector (`tools: true`) authorizes the loader unless it is
    // explicitly denied; a concrete selector must retain the advertised loader
    // spelling itself.
    ...loadSkillTools,
    ...(input.childConfig?.delegateIds?.length
      ? buildHostedDelegateTools(context, {
        delegates: input.childConfig.delegateIds,
        selfId: input.childAgentId,
        taskContext: input.childToolContext,
        security: input.childConfig.security,
      })
      : {}),
  };
}

/** Builds the child run context for a nested hosted agent invocation. */
export function buildHostedChildToolContext(
  globalToolContext: ChildRunContext,
  childAgentId: string,
  childConfig: DefaultHostedChildAgentExecutionConfig | undefined,
  durableChildRun?: HostedChildRunIdentifiers,
): ChildRunContext {
  const childContext: ChildRunContext = {
    ...globalToolContext,
    agentId: childAgentId,
    ...(childConfig
      ? {
        availableSkillIds: childConfig.availableSkillIds,
        skillSelectorPolicy: childConfig.skillSelectorPolicy,
        skillSourcePaths: childConfig.skillSourcePaths,
      }
      : {}),
    ...(childConfig?.toolNames ? { availableToolNames: childConfig.toolNames } : {}),
    loadedSkillResponses: {},
    loadedSkillReferenceResponses: {},
    ...(durableChildRun
      ? {
        conversationId: durableChildRun.childConversationId,
        parentRunId: durableChildRun.childRunId,
        parentMessageId: durableChildRun.childMessageId,
      }
      : {}),
  };
  inheritHostedChildInferenceAuthority(childContext, globalToolContext);
  return childContext;
}

/** Fetches project steering for a given project / auth / branch combination. */
export function fetchProjectSteering(
  context: NodeVeryfrontCloudAgentServiceContext,
  input: { projectId: string | null; authToken: string; branchId?: string | null },
  agentId?: string,
) {
  return fetchDefaultHostedProjectSteering({
    ...input,
    fetchProjectInstructions: (lookup) => getProjectInstructions(context, lookup, agentId),
    fetchSkills: (lookup) => getSkillsConfig(context, lookup, agentId),
    trace: context.trace,
    traceOperationName: "chat.fetchSteering",
  });
}

/** Settle with `promise`, or reject with the abort reason as soon as `signal` aborts. */
function raceHostedChildAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function providerOnlyToolNamesField(
  agentConfig: RuntimeAgentMarkdownDefinition,
): { providerOnlyToolNames?: string[] } {
  if (agentConfig.tools === true || !agentConfig.providerTools?.length) return {};
  const callable = new Set(agentConfig.tools === false ? [] : agentConfig.tools ?? []);
  const providerOnly = agentConfig.providerTools.filter((name) => !callable.has(name));
  return providerOnly.length > 0 ? { providerOnlyToolNames: providerOnly } : {};
}

/** Resolves the execution config for a hosted child agent invocation. */
export async function resolveHostedChildAgentExecutionConfig(
  context: NodeVeryfrontCloudAgentServiceContext,
  taskContext: ChildRunContext,
  childAgentId: string,
  projectId: string,
  abortSignal?: AbortSignal,
  inheritedSecurity?: AgentSecurityConfig,
): Promise<DefaultHostedChildAgentExecutionConfig | undefined> {
  const branchId = projectId === taskContext.projectId ? taskContext.branchId : null;
  // A locally discovered agent ships with this deployment, so its tools are
  // this deployment's tools. Any other agent is read from the API and never
  // receives them (see `localHostTools`).
  // The ID alone is not enough: another project may save an agent with the
  // same ID, and that agent must be read from the API for the target project.
  const deploymentProjectId = taskContext.deploymentProjectId === undefined
    ? taskContext.projectId
    : taskContext.deploymentProjectId;
  const isLocallyDiscovered = Boolean(projectId) && projectId === deploymentProjectId &&
    getProjectAgentRuntime(context).agents.has(childAgentId);
  let agentConfig: HostedProjectAgentDefinition;
  if (isLocallyDiscovered) {
    agentConfig = await resolveAgentConfig(context, childAgentId);
  } else {
    // A saved project agent is not part of this service's discovered runtime.
    // Read its definition through the API so the child runs with the target
    // agent's own instructions and tool selection, never the parent's toolset.
    // An unknown agent ID fails with CHILD_AGENT_NOT_FOUND instead of running
    // an unconfigured fork of the parent.
    if (!projectId) return undefined;
    agentConfig = await fetchHostedProjectAgentDefinition({
      apiUrl: context.infrastructure.getConfig().VERYFRONT_API_URL,
      authToken: taskContext.authToken,
      projectId,
      agentId: childAgentId,
      branchId,
      runtimeTargetKind: projectId === taskContext.projectId ? taskContext.runtimeTargetKind : null,
      abortSignal,
    });
  }
  // Mirror the factory for the closed selector before any field is read.
  agentConfig = applyClosedRuntimeToolSelector(agentConfig);
  const steering = await raceHostedChildAbort(
    fetchProjectSteering(context, {
      projectId: projectId || null,
      authToken: taskContext.authToken,
      branchId,
    }, childAgentId),
    abortSignal,
  );
  const skillSelectorSnapshot = resolveRuntimeSkillSelectorForAgent({
    skills: steering.skills,
    agentId: childAgentId,
    selector: agentConfig.skills === false ? [] : agentConfig.skills,
  });
  // Resolve startup inside the target's existing authorization, never the parent's catalog.
  // A closed tool selector has no skill loader, so startup is omitted as in the factory.
  const configuredBootstrapSkill = agentConfig.tools === false
    ? undefined
    : agentConfig.bootstrapSkill;
  const bootstrapSkill = configuredBootstrapSkill === undefined
    ? undefined
    : (skillSelectorSnapshot.definitions.find((skill) =>
      skill.ownerAgentId === childAgentId && skill.shortName === configuredBootstrapSkill
    ) ?? skillSelectorSnapshot.definitions.find((skill) => skill.id === configuredBootstrapSkill))
      ?.id;
  if (configuredBootstrapSkill !== undefined && bootstrapSkill === undefined) {
    throw CONFIG_INVALID.create({ detail: "Configured startup skill is not authorized" });
  }
  const toolNames = resolveHostedChildToolNames(agentConfig, skillSelectorSnapshot);
  // The skill catalog and the load_skill fork guidance both advertise the
  // loader, so they must track its effective availability: an undefined
  // selector (`tools: true`) exposes it unless explicitly denied, and a
  // concrete selector exposes it only when it survived denial filtering.
  const skillLoaderExposed = toolNames === undefined
    ? agentConfig.deniedTools?.some(isLoadSkillToolName) !== true
    : toolNames.some(isLoadSkillToolName);
  const thinking = agentConfig.thinking?.enabled === false ? 0 : agentConfig.thinking?.budgetTokens;
  const security = withCallerStreamMasking(agentConfig.security, inheritedSecurity);

  return {
    system: buildVeryfrontCloudRuntimeInstructions({
      agentConfig,
      projectId: projectId || null,
      branchId,
      instructions: steering.instructions,
      skills: skillLoaderExposed ? skillSelectorSnapshot.definitions : [],
      availableToolNames: toolNames,
      skillLoaderToolName: resolveHostedRuntimeSkillLoaderToolName(toolNames),
    }),
    ...(bootstrapSkill === undefined ? {} : { bootstrapSkill }),
    ...(agentConfig.model ? { model: agentConfig.model } : {}),
    ...(agentConfig.temperature === undefined ? {} : { temperature: agentConfig.temperature }),
    ...(agentConfig.parallelToolCalls === undefined
      ? {}
      : { parallelToolCalls: agentConfig.parallelToolCalls }),
    ...(security === undefined ? {} : { security }),
    ...(agentConfig.maxSteps === undefined ? {} : { maxSteps: agentConfig.maxSteps }),
    ...(agentConfig.maxStepOutputTokens === undefined
      ? {}
      : { maxStepOutputTokens: agentConfig.maxStepOutputTokens }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(toolNames === undefined ? {} : { toolNames }),
    ...(agentConfig.deniedTools?.length ? { deniedToolNames: [...agentConfig.deniedTools] } : {}),
    mcpServers: resolveMcpServers(context.options, agentConfig),
    availableSkillIds: skillLoaderExposed ? skillSelectorSnapshot.allowedSkillIds : [],
    skillSelectorPolicy: skillSelectorSnapshot.policy,
    ...(Object.keys(skillSelectorSnapshot.skillSourcePaths).length > 0
      ? { skillSourcePaths: skillSelectorSnapshot.skillSourcePaths }
      : {}),
    ...(agentConfig.delegates === undefined ? {} : { delegateIds: agentConfig.delegates }),
    ...(isLocallyDiscovered ? { localHostTools: true } : {}),
    ...providerOnlyToolNamesField(agentConfig),
    ...(agentConfig.allowedModels?.length ? { allowedModels: [...agentConfig.allowedModels] } : {}),
  };
}

/**
 * Pins the deployment project identity on a root run context before any
 * `project_reference` switch can rewrite `projectId`. Child contexts spread
 * their parent context, so they inherit the pinned value unchanged.
 */
function bindHostedDeploymentProjectId(
  context: NodeVeryfrontCloudAgentServiceContext,
  runContext: ChildRunContext,
): void {
  if (runContext.deploymentProjectId !== undefined) return;
  runContext.deploymentProjectId = context.infrastructure.getConfig().VERYFRONT_PROJECT_ID ??
    (runContext.projectId || null);
}

/** Creates the invoke_agent tool for the given child context. */
export function createInvokeAgentTool(
  context: NodeVeryfrontCloudAgentServiceContext,
  childContext: ChildRunContext,
  options?: { requireDurable?: boolean; inheritedSecurity?: AgentSecurityConfig },
) {
  bindHostedDeploymentProjectId(context, childContext);
  return createDefaultHostedInvokeAgentTool({
    context: childContext,
    getConfig: () => getInvokeAgentConfig(context),
    logger: context.infrastructure.logger,
    trace: context.trace,
    setTraceAttributes: context.infrastructure.setActiveSpanAttributes,
    createBashTool: context.options.createBashTool,
    // Resolved ids are unprefixed, so hosted identity is stated explicitly.
    hostedModel: true,
    resolveModelId: resolveVeryfrontCloudModelId,
    resolveProvider: getVeryfrontCloudProviderFromModelId,
    resolveModelThinking: resolveVeryfrontCloudModelThinking,
    resolveProviderOptions: resolveVeryfrontCloudThinkingProviderOptions,
    resolveReasoning: resolveVeryfrontCloudReasoningOption,
    shouldRethrowError: shouldRethrowInvokeAgentError,
    buildGlobalTools: (globalToolContext, childAgentId, childConfig, durableChildRun) => {
      const childToolContext = buildHostedChildToolContext(
        globalToolContext,
        childAgentId,
        childConfig,
        durableChildRun,
      );
      return buildHostedChildGlobalTools(context, {
        childAgentId,
        childConfig,
        childToolContext,
      });
    },
    resolveChildAgentExecutionConfig: (childAgentId, projectId, lookup) =>
      resolveHostedChildAgentExecutionConfig(
        context,
        childContext,
        childAgentId,
        projectId,
        lookup?.abortSignal,
        options?.inheritedSecurity,
      ),
    refreshProjectSkillIds: (projectSkillContext) =>
      refreshProjectSkillIds(context, projectSkillContext),
    createAgentServiceSandboxTools,
    createLiveStudioTools: createLiveStudioMcpTools,
    createRemoteToolSource: getRemoteToolSourceFactory(context),
    createToolsFromRemoteDefinitions,
    requireDurableInvokeAgent: options?.requireDurable,
    inheritedSecurity: options?.inheritedSecurity,
  });
}

/** Builds the set of delegate agent tools for the given delegate ids. */
export function buildHostedDelegateTools(
  context: NodeVeryfrontCloudAgentServiceContext,
  input: {
    delegates: readonly string[];
    selfId: string;
    taskContext: ChildRunContext;
    /** Protections of the calling agent. */
    security?: AgentSecurityConfig;
  },
): HostToolSet {
  const invokeAgent = createInvokeAgentTool(context, input.taskContext, {
    requireDurable: true,
    inheritedSecurity: input.security,
  });
  return buildAgentDelegateTools({
    delegates: input.delegates,
    selfId: input.selfId,
    resolveAgent: (delegateId) => getProjectAgentRuntime(context).agents.get(delegateId),
    executeDelegate: ({ delegateId, toolInput, context: executionContext }) =>
      invokeAgent.execute({
        agent_id: delegateId,
        description: `Run ${delegateId} specialist task`,
        prompt: toolInput.input,
      }, executionContext),
  });
}

/** The shape of a hosted delegation binding (fixed-target vs. generic). */
export type HostedDelegationBinding =
  | { kind: "scoped"; delegateIds: string[] }
  | { kind: "generic" };

/**
 * Resolves the delegation binding from an agent config. Agents with an explicit
 * `delegates` list use scoped delegation; all others use generic invoke_agent.
 */
export function resolveHostedDelegationBinding(
  agentConfig: RuntimeAgentMarkdownDefinition | undefined,
): HostedDelegationBinding {
  if (agentConfig?.delegates !== undefined) {
    return { kind: "scoped", delegateIds: agentConfig.delegates };
  }
  return { kind: "generic" };
}
