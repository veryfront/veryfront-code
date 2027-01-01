import { preloadHostedCatalog } from "./hosted-catalog-preload.ts";
import { VERYFRONT_CLOUD_MODEL_PREFIX } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { inheritHostedToolRunAuthorization } from "./tool-run-authorization.ts";
import { fetchHostedProjectAgentDefinition } from "./project-agent-definition-resolver.ts";
import {
  configureHostedPlatformDependencySource,
  hostedPlatformDependencyCredential,
} from "./platform-dependency-credential.ts";
import { createHostedProjectRemoteToolSources } from "./project-remote-tool-source.ts";
import { createHostedDelegatedUserApiClient } from "./delegated-user-credential.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import {
  createHostedDelegatedProjectReferenceResolver,
  createHostedDelegatedUserTools,
  withDelegatedUserPlatformToolPolicy,
} from "./delegated-user-tools.ts";
import { inheritHostedAgentPauseCapability } from "./manual-pause-credential.ts";
import { hostedTerminalToolSourceFactory } from "./terminal-credential.ts";
/** Chat execution preparation and runtime wiring for the cloud agent service. */
import { type HostToolSet, sleepTool } from "#veryfront/tool";
import {
  markTrustedHostToolProvenance,
  markTrustedHostToolSet,
} from "#veryfront/tool/host-tool-provenance.ts";
import { withPlatformHostToolAliases } from "../platform-host-tools.ts";
import { CANONICAL_FORM_INPUT_TOOL_ID } from "../platform-tool-names.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import { resolveStudioOrigin } from "#veryfront/integrations/studio-origin.ts";
import {
  buildAgentRunTraceAttributes,
  buildExecuteToolTraceAttributes,
  buildProjectServiceTraceAttributes,
  buildScheduleTraceAttributes,
} from "./trace-attributes.ts";
import { createHostedFormInputTool } from "./form-input-tool.ts";
import { createApiOwnedHostedWebFetchTool, createHostedWebFetchTool } from "./web-fetch-tool.ts";
import { hostedChatRequestIncludesTool } from "./chat-request.ts";
import { type HostedChatRuntimeCreationResult } from "./chat-runtime-contract.ts";
import type { HostedConversationRootRunContext } from "../conversation/root-run-lifecycle.ts";
import { type AgentRuntimeMessage } from "../runtime/message-adapter.ts";
import {
  createDefaultHostedChatRuntime,
  type DefaultHostedChatRuntimeCreationOptions,
  type DefaultHostedChatRuntimeTaskContext,
} from "./default-chat-runtime.ts";
import { createHostedRootLocalToolRuntime } from "./root-sandbox-tool-source.ts";
import {
  createRunScopedVeryfrontCloudContextSummaryGenerator,
} from "./context-summary-generator.ts";
import { createDefaultHostedProjectSteeringRefresh } from "./default-project-steering-refresh.ts";
import type { HostedChatContextBudgetOptions } from "./chat-preparation.ts";
import { applyAgentProjectContextChange } from "../project/context.ts";
import { runWithProjectAgentRuntime } from "../project/agent-runtime.ts";
import { buildInteractiveVeryfrontCloudRuntimeInstructions } from "./cloud-runtime-system-messages.ts";
import {
  type AgentServiceRuntimeConfig,
  type CreateAgentServiceRuntimeOptions,
} from "../service/runtime.ts";
import { resolveAgentServiceInferenceApiBaseUrl } from "../service/config.ts";
import type { AgentServiceServerLifecycle } from "../service/server.ts";
import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import {
  createAgentServiceRegistrationLifecycle,
  resolveAgentServiceRegistrationInput,
} from "../service/registration.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  bindHostedChildModelStreamTimeouts,
  createHostedInferenceModelResolver,
  createHostedRuntimeWithChildInferenceAuthority,
} from "./inference-credential.ts";
import type { AgentRuntimeInternalOptions } from "../runtime/index.ts";
import type { PreparedHostedChatExecution } from "./prepared-chat-execution.ts";
import {
  runPreparedHostedChatExecutionDetached,
  streamPreparedHostedChatExecutionToAgUiResponse,
} from "./prepared-chat-execution.ts";
import {
  createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions,
  resolveVeryfrontCloudChatStreamWatchdogOptions,
} from "./cloud-prepared-chat-execution-runtime.ts";
import { DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS } from "#veryfront/chat/stream-watchdog.ts";
import { resolveHostedModelRuntimeOptions } from "./hosted-model-stream-timeouts.ts";
import {
  type HostedModelCatalogWaitBudget,
  prepareVeryfrontCloudHostedChatExecution,
} from "./cloud-chat-execution-preparation.ts";
import {
  getDefaultAgentId,
  getProjectAgentRuntime,
  getRemoteToolSourceFactory,
  getResolvedAgentConfig,
  type NodeVeryfrontCloudAgentServiceContext,
  resolveAgentConfig,
} from "./cloud-agent-config.ts";
import {
  buildHostedDelegateTools,
  createInvokeAgentTool,
  createLoadSkillTool,
  fetchProjectSteering,
  getDiscoveredHostTools,
  getProjectInstructions,
  getSkillsConfig,
  refreshProjectSkillIds,
  resolveHostedDelegationBinding,
  resolveMcpServers,
  setFilteredTraceAttributes,
} from "./cloud-agent-child-tools.ts";
import {
  getServerResolvedProviderReplayCheckpoints,
  resolveHostedRequestToolExposureCheckpoint,
} from "./runtime-request-config.ts";
import { resolveHostedRequestPreparationSignal } from "../service/request-preparation-context.ts";

const DEFAULT_FORWARDED_CONFIG_NAMESPACE = "veryfront";
const DEFAULT_PROJECT_NAVIGATION_TOOL_NAMES = ["studio_open_project"];
const reflectApply = Reflect.apply;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

function hasOwn(value: HostToolSet | PropertyDescriptor, key: PropertyKey): boolean {
  return reflectApply(objectHasOwn, Object, [value, key]) as boolean;
}

function ownDataValue(value: HostToolSet, key: string): unknown {
  const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [value, key]) as
    | PropertyDescriptor
    | undefined;
  return descriptor !== undefined && hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function dataDescriptor(value: unknown): PropertyDescriptor {
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.configurable = true;
  descriptor.enumerable = true;
  descriptor.writable = true;
  descriptor.value = value;
  return descriptor;
}

function defineData(target: HostToolSet, key: string, value: unknown): void {
  reflectApply(objectDefineProperty, Object, [target, key, dataDescriptor(value)]);
}

function copyOwnDataTools(target: HostToolSet, source: HostToolSet): void {
  const keys = reflectApply(objectKeys, Object, [source]) as string[];
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const value = ownDataValue(source, key);
    if (value !== undefined) defineData(target, key, value);
  }
}

/** Full type of a prepared cloud agent chat execution, ready to stream or detach. */
export type NodeVeryfrontCloudAgentServicePreparedExecution = PreparedHostedChatExecution & {
  config: AgentServiceRuntimeConfig;
  agent: HostedChatRuntimeCreationResult["agent"];
  runtimeKind: "framework";
  finalMessages: AgentRuntimeMessage[];
  messages: PreparedHostedChatExecution["messages"];
  rootRunContext: HostedConversationRootRunContext;
};

/** Builds the local tool set for a root chat runtime task context. */
const API_OWNED_WEB_FETCH_NAMES = ["web_fetch", "veryfront__web_fetch"] as const;

export function buildLocalTools(
  context: NodeVeryfrontCloudAgentServiceContext,
  options: DefaultHostedChatRuntimeCreationOptions,
  taskContext: DefaultHostedChatRuntimeTaskContext,
  request?: Pick<ParsedHostedChatRequest, "forwardedProps">,
  /** The delegated read tools of a run that carries a delegated user grant. */
  delegatedUserTools?: HostToolSet,
): HostToolSet {
  const config = context.infrastructure.getConfig();
  const projectTools = getDiscoveredHostTools({ agentId: taskContext.agentId });
  const apiOwnsWebFetch = API_OWNED_WEB_FETCH_NAMES.some((name) =>
    hostedChatRequestIncludesTool(request?.forwardedProps, name)
  );
  const platformTools = markTrustedHostToolSet({
    // Persist canonical form ownership so replay remains safe after project tools change.
    [CANONICAL_FORM_INPUT_TOOL_ID]: {
      ...createHostedFormInputTool(taskContext, config.VERYFRONT_API_URL, {
        controlPlaneReplay: Boolean(taskContext.parentRunId && taskContext.conversationId),
      }),
      id: CANONICAL_FORM_INPUT_TOOL_ID,
    },
    load_skill: createLoadSkillTool(context, taskContext),
    sleep: sleepTool,
    // When the API attaches its own web_fetch, under either name the model can
    // call, it parks the run on the call and applies its checks. The host
    // offers the definition and waits for that; it must never fetch itself.
    web_fetch: apiOwnsWebFetch ? createApiOwnedHostedWebFetchTool() : createHostedWebFetchTool(),
    // Present only for a run that acts for a person: without a grant these
    // tools do not exist, so nothing can call them.
    ...delegatedUserTools,
  });
  const tools = withPlatformHostToolAliases(platformTools, projectTools);
  if (apiOwnsWebFetch && platformTools.web_fetch !== undefined) {
    // A project tool named web_fetch normally keeps the bare name. The API
    // treats that call as its own, so the project's execute must not run it.
    copyOwnDataTools(tools, { web_fetch: platformTools.web_fetch });
  }

  if (options.allowDelegation !== false) {
    const agentConfig = options.liveProjectSteering?.agent;
    const binding = resolveHostedDelegationBinding(agentConfig);
    if (binding.kind === "scoped") {
      const delegateTools = buildHostedDelegateTools(context, {
        delegates: binding.delegateIds,
        selfId: agentConfig?.id ?? taskContext.agentId ?? "veryfront",
        taskContext,
        security: options.security,
      });
      copyOwnDataTools(tools, markTrustedHostToolSet(delegateTools));
    } else {
      // Generic invoke_agent remains the platform tool for dynamic agent
      // selection. Explicit scoped delegate bindings opt into fixed targets.
      const invokeAgentTool = createInvokeAgentTool(context, taskContext, {
        inheritedSecurity: options.security,
      });
      copyOwnDataTools(
        tools,
        withPlatformHostToolAliases(
          { invoke_agent: markTrustedHostToolProvenance(invokeAgentTool) },
          tools,
        ),
      );
    }
  }

  return tools;
}

/**
 * @internal The `veryfront-api` servers a platform dependency source of a
 * local wrapper uses. The private runner enforces the signed wrapper grant.
 * Model inventory allow lists do not restrict it; service ceilings and
 * explicit denials do. A delegated grant that carries `deployments.promote`
 * closes `create_deployment` here as on the run's own servers, and one that
 * carries `evals.run` closes `create_eval_run`, so a wrapper cannot deploy or
 * run an eval around the approval card.
 */
export function platformDependencyMcpServers(
  options: Parameters<typeof resolveMcpServers>[0],
  agentConfig: Parameters<typeof resolveMcpServers>[1] & { deniedTools?: readonly string[] },
  delegatedCapabilities: readonly string[],
): readonly AgentServiceMcpServerConfig[] {
  const servers = resolveMcpServers(options, agentConfig)
    .filter((server) => server.kind === "veryfront-api")
    .map((server): AgentServiceMcpServerConfig => ({
      ...server,
      toolPolicy: {
        ...server.toolPolicy,
        deny: [
          ...new Set([
            ...(server.toolPolicy?.deny ?? []),
            ...(agentConfig?.deniedTools ?? []),
          ]),
        ],
        allow: options.mcpServers?.find((host) =>
          host.kind === server.kind && host.id === server.id
        )?.toolPolicy?.allow,
      },
    }));
  return withDelegatedUserPlatformToolPolicy(servers, delegatedCapabilities);
}

/** Creates the project steering refresh object for the chat runtime. */
export function createProjectSteeringRefresh(context: NodeVeryfrontCloudAgentServiceContext) {
  return createDefaultHostedProjectSteeringRefresh({
    fetchProjectInstructions: (lookup) => getProjectInstructions(context, lookup),
    fetchSkills: (lookup) => getSkillsConfig(context, lookup),
    buildInstructions: buildInteractiveVeryfrontCloudRuntimeInstructions,
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: DEFAULT_PROJECT_NAVIGATION_TOOL_NAMES,
    },
    logger: context.infrastructure.logger,
  });
}

/** Creates the hosted chat runtime for the given options. */
export async function createAgentRuntime(
  context: NodeVeryfrontCloudAgentServiceContext,
  options: DefaultHostedChatRuntimeCreationOptions,
  runtimeOptions?: AgentRuntimeInternalOptions,
  terminalRequest?: ParsedHostedChatRequest,
  preload?: ReturnType<typeof preloadHostedCatalog>,
  catalogWait?: HostedModelCatalogWaitBudget,
): Promise<HostedChatRuntimeCreationResult> {
  const config = context.infrastructure.getConfig();
  // Validate host model budgets before any cleanup-owning resource is created.
  const hostedRuntimeOptions = resolveHostedModelRuntimeOptions(
    config,
    runtimeOptions,
    resolveVeryfrontCloudChatStreamWatchdogOptions().idleTimeoutMs ??
      DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS,
    (message, metadata) => context.infrastructure.logger.warn(message, metadata),
  );
  // Delegated child runtimes inherit the same budgets through private authority.
  bindHostedChildModelStreamTimeouts(options, hostedRuntimeOptions.modelStreamTimeouts);
  // The delegated user grant of this run, if the control plane sent one. The
  // client is the grant's only reader and stops with the run: cleanup aborts
  // it, and each tool call also follows the run's own abort signal.
  const delegatedRunEnd = new AbortController();
  const delegatedUserApi = terminalRequest
    ? createHostedDelegatedUserApiClient(terminalRequest, {
      apiBaseUrl: config.VERYFRONT_API_URL,
      // The host transport bound to the API origin: it refuses every other
      // destination and every redirect, so the grant cannot leave the API.
      fetch: createVeryfrontApiOriginBoundOutboundFetch(config.VERYFRONT_API_URL),
      signal: delegatedRunEnd.signal,
    })
    : undefined;
  if (delegatedUserApi) {
    // Bind the dispatch grant to the run's key before any tool is offered or
    // called, so the capabilities and the first call see the bound grant. An
    // API that does not bind yet answers with an unbound grant, which works
    // as before; a refused binding keeps the dispatch grant.
    try {
      await delegatedUserApi.bind();
    } catch (error) {
      delegatedRunEnd.abort(new Error("Hosted run ended"));
      throw error;
    }
  }
  if (terminalRequest) {
    const sourceFactory = getRemoteToolSourceFactory(context);
    try {
      await configureHostedPlatformDependencySource(
        terminalRequest,
        async (scope, authToken, owner) => {
          const agentConfig = owner === terminalRequest
            ? options.liveProjectSteering?.agent
            : scope.projectId === (config.VERYFRONT_PROJECT_ID ?? options.projectId) &&
                getProjectAgentRuntime(context).agents.has(scope.agentId)
            ? await resolveAgentConfig(context, scope.agentId)
            : await fetchHostedProjectAgentDefinition({
              apiUrl: config.VERYFRONT_API_URL,
              authToken,
              projectId: scope.projectId,
              agentId: scope.agentId,
              branchId: scope.projectId === options.projectId ? options.branchId : null,
              runtimeTargetKind: scope.projectId === options.projectId
                ? options.runtimeTargetKind
                : null,
            });
          if (!agentConfig) return undefined;
          const mcpServers = platformDependencyMcpServers(
            context.options,
            agentConfig,
            // The root run's own wrappers act in the run that holds the grant, so
            // they lose create_deployment and create_eval_run too; a child agent's scope keeps them.
            owner === terminalRequest ? delegatedUserApi?.capabilities() ?? [] : [],
          );
          return createHostedProjectRemoteToolSources({
            authToken,
            apiMcpUrl: config.VERYFRONT_MCP_URL,
            mcpServers,
            getProjectId: () => scope.projectId,
            defaultProjectId: scope.projectId,
            createRemoteToolSource: hostedTerminalToolSourceFactory(
              owner,
              config.VERYFRONT_MCP_URL,
              sourceFactory,
              () => hostedPlatformDependencyCredential(owner),
            ),
          })[0];
        },
      );
    } catch (error) {
      // The runtime below never took the client over, so end it here.
      delegatedRunEnd.abort(new Error("Hosted run ended"));
      throw error;
    }
  }
  const projectRuntime = getProjectAgentRuntime(context);
  const refreshSystem = createProjectSteeringRefresh(context);
  const delegatedUserTools = delegatedUserApi
    ? createHostedDelegatedUserTools(delegatedUserApi, {
      // The admin tools link the account's Billing and members pages in Studio.
      studioOrigin: resolveStudioOrigin(config.VERYFRONT_API_URL, getHostBootEnv("STUDIO_URL")),
      // user_eval_run acts only in the project the run is in.
      projectId: options.projectId,
    })
    : undefined;
  let turnEndRequested = false;
  const localToolRuntime = createHostedRootLocalToolRuntime({
    allowedToolNames: options.allowedTools,
    apiUrl: config.VERYFRONT_API_URL,
    authToken: options.authToken,
    createBashTool: context.options.createBashTool,
    buildBaseTools: (taskContext) =>
      buildLocalTools(context, options, taskContext, terminalRequest, delegatedUserTools),
  });

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    if (!cleanupPromise) {
      delegatedRunEnd.abort(new Error("Hosted run ended"));
      cleanupPromise = localToolRuntime.cleanup();
    }
    return cleanupPromise;
  };
  try {
    return await createHostedRuntimeWithChildInferenceAuthority(
      options,
      terminalRequest,
      { apiBaseUrl: resolveAgentServiceInferenceApiBaseUrl(config) },
      () =>
        createDefaultHostedChatRuntime(
          {
            options,
            hostToolPolicy: context.options.hostToolPolicy,
            projectDefinitionBootstrap: context.options.projectDefinitionBootstrap,
            projectDefinitionBootstrapEnabled: context.projectDefinitionBootstrapEnabled,
            projectDefinitionBootstrapSignal: resolveHostedRequestPreparationSignal(),
            sourceIntegrationPolicy: projectRuntime.sourceIntegrationPolicy,
            config: {
              apiUrl: config.VERYFRONT_API_URL,
              apiMcpUrl: config.VERYFRONT_MCP_URL,
              studioMcpUrl: config.VERYFRONT_STUDIO_MCP_URL,
              // A grant with deployments.promote closes create_deployment, and one with
              // evals.run closes create_eval_run, so each waits on the person's approval card.
              mcpServers: withDelegatedUserPlatformToolPolicy(
                resolveMcpServers(context.options, options.liveProjectSteering?.agent),
                delegatedUserApi?.capabilities() ?? [],
              ),
            },
            buildLocalTools: localToolRuntime.buildLocalTools,
            cleanup,
            refreshSystem,
            onSteeringMutation: async ({ mutation, taskContext }) => {
              if (mutation.skillsChanged) {
                // Pass the live task context (not a spread copy) so the refreshed
                // owner-scoped skill ids and source paths actually land on the run.
                await refreshProjectSkillIds(context, taskContext);
              }
            },
            onStudioProjectSwitch: async ({ projectId, projectSlug, taskContext }) => {
              if (!applyAgentProjectContextChange(taskContext, projectId, projectSlug)) {
                return false;
              }

              await refreshProjectSkillIds(context, taskContext);
              return true;
            },
            ...(delegatedUserApi
              ? {
                delegatedProjectSwitch: {
                  resolveProjectReference: createHostedDelegatedProjectReferenceResolver(
                    delegatedUserApi,
                  ),
                  endTurn: () => {
                    turnEndRequested = true;
                  },
                },
              }
              : {}),
            projectScopedRemoteToolOptions: {
              projectNavigationToolNames: DEFAULT_PROJECT_NAVIGATION_TOOL_NAMES,
            },
            createRemoteToolSource: hostedTerminalToolSourceFactory(
              terminalRequest,
              config.VERYFRONT_MCP_URL,
              getRemoteToolSourceFactory(context),
              terminalRequest
                ? () => hostedPlatformDependencyCredential(terminalRequest)
                : undefined,
              preload && ((actual, server) =>
                preload.take(
                  options,
                  config.VERYFRONT_MCP_URL,
                  getRemoteToolSourceFactory(context),
                  actual,
                  server,
                )),
            ),
            traceRemoteTools: context.trace,
            traceLocalTools: {
              trace: (spanName, operation) =>
                context.infrastructure.tracer.trace(spanName, operation),
              buildAttributes: ({ toolName, toolCallId }) =>
                buildExecuteToolTraceAttributes({
                  toolName,
                  toolCallId,
                }),
              setAttributes: (attributes) => setFilteredTraceAttributes(context, attributes),
            },
            logger: context.infrastructure.logger,
          },
          delegatedUserApi
            ? { ...hostedRuntimeOptions, shouldEndTurn: () => turnEndRequested }
            : hostedRuntimeOptions,
          catalogWait,
        ),
    );
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

function setPrepareChatExecutionStartAttributes(
  context: NodeVeryfrontCloudAgentServiceContext,
  input: { projectId: string | null; userId: string },
): void {
  const span = context.infrastructure.tracer.scope().active();
  span?.setAttributes({
    "chat.projectId": input.projectId ?? "none",
    "chat.userId": input.userId,
  });
}

/** Records a prepared run on the active span and logs the model it uses. */
export function recordPreparedChatExecution(
  context: NodeVeryfrontCloudAgentServiceContext,
  input: {
    conversationId?: string;
    projectId: string | null;
    userId: string;
    agentId: string;
    agentName?: string;
    modelId?: string;
    runId?: string;
    upstreamParentConversationId?: string;
    upstreamParentRunId?: string;
    spawnedFromToolCallId?: string;
    runtimeKind: "framework";
    forwardedProps?: Record<string, unknown>;
    projectServiceTraceAttributes?: ReturnType<typeof buildProjectServiceTraceAttributes>;
  },
): void {
  const scheduleTraceAttributes = buildScheduleTraceAttributes(input.forwardedProps);
  const span = context.infrastructure.tracer.scope().active();
  span?.setAttributes(
    buildAgentRunTraceAttributes({
      operationName: "invoke_agent",
      conversationId: input.conversationId,
      projectId: input.projectId,
      userId: input.userId,
      agentId: input.agentId,
      agentName: input.agentName,
      modelId: input.modelId,
      runId: input.runId,
      parentConversationId: input.upstreamParentConversationId,
      parentRunId: input.upstreamParentRunId,
      toolCallId: input.spawnedFromToolCallId,
      scheduleId: typeof scheduleTraceAttributes["schedule.id"] === "string"
        ? scheduleTraceAttributes["schedule.id"]
        : null,
      scheduleName: typeof scheduleTraceAttributes["schedule.name"] === "string"
        ? scheduleTraceAttributes["schedule.name"]
        : null,
    }),
  );
  span?.setAttributes({
    "agent.runtime.kind": input.runtimeKind,
    ...input.projectServiceTraceAttributes,
    ...scheduleTraceAttributes,
  });
  context.infrastructure.logger.info("Prepared agent run", {
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.upstreamParentRunId ? { parentRunId: input.upstreamParentRunId } : {}),
    projectId: input.projectId,
    agentId: input.agentId,
    // Without the gateway prefix, so the value matches the child fork log line.
    ...(input.modelId
      ? {
        model: input.modelId.startsWith(VERYFRONT_CLOUD_MODEL_PREFIX)
          ? input.modelId.slice(VERYFRONT_CLOUD_MODEL_PREFIX.length)
          : input.modelId,
      }
      : {}),
  });
}

/** Creates context budget options from the deployed hosted service configuration. */
export function createHostedChatContextBudgetOptions(
  context: NodeVeryfrontCloudAgentServiceContext,
  req: ParsedHostedChatRequest,
  agentConfig: { model?: string },
  abortSignal: AbortSignal,
): HostedChatContextBudgetOptions | undefined {
  const config = context.infrastructure.getConfig();
  if (!config.VERYFRONT_CONTEXT_COMPACTION_ENABLED || !req.durableRootRun) {
    return undefined;
  }

  return {
    tokenBudget: config.VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET,
    reserveTokens: config.VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS,
    recentTailTokens: config.VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS,
    minimumRecentTurns: config.VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS,
    maxSummaryTokens: config.VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS,
    summaryGenerator: createRunScopedVeryfrontCloudContextSummaryGenerator(
      {
        apiUrl: config.VERYFRONT_API_URL,
        authToken: req.authToken,
        projectSlug: req.projectSlug,
        model: config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL ?? agentConfig.model,
        maxOutputTokens: config.VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS,
        maxInputTokens: config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS,
        abortSignal,
      },
      () =>
        createHostedInferenceModelResolver(req, {
          apiBaseUrl: resolveAgentServiceInferenceApiBaseUrl(config),
        }),
    ),
    logger: {
      debug: (message, metadata) => context.infrastructure.logger.debug(message, metadata),
      warn: (message, metadata) => context.infrastructure.logger.warn(message, metadata),
      error: (message, metadata) => context.infrastructure.logger.error(message, metadata),
    },
  };
}

/** Prepares the chat execution within the project agent runtime scope. */
export async function prepareChatExecutionWithinProjectRuntime(
  context: NodeVeryfrontCloudAgentServiceContext,
  req: ParsedHostedChatRequest,
): Promise<NodeVeryfrontCloudAgentServicePreparedExecution> {
  const {
    userId,
    authToken,
    projectId,
    conversationId,
    upstreamParentConversationId,
    upstreamParentRunId,
    spawnedFromToolCallId,
  } = req;
  const config = context.infrastructure.getConfig();
  const resolveModelRuntime = createHostedInferenceModelResolver(req, {
    apiBaseUrl: resolveAgentServiceInferenceApiBaseUrl(config),
  });
  const projectServiceTraceAttributes = buildProjectServiceTraceAttributes({
    projectSlug: req.projectSlug,
    readEnv: getEnv,
  });

  setPrepareChatExecutionStartAttributes(context, { projectId, userId });

  const requestedAgentId = req.agentId ?? getDefaultAgentId(context);
  // veryfront-api is the trusted caller for request-scoped project-agent config.
  const agentConfig = req.agentConfig ?? await resolveAgentConfig(context, requestedAgentId);
  const preparationSignal = resolveHostedRequestPreparationSignal();
  let preload: ReturnType<typeof preloadHostedCatalog>;
  const {
    effectiveMessages,
    rootRunContext,
    runtime: { agent, runtimeKind, modelId, cleanup },
    finalMessages,
  } = await prepareVeryfrontCloudHostedChatExecution({
    request: req,
    hostToolPolicy: context.options.hostToolPolicy,
    serverResolvedToolExposureCheckpoint: resolveHostedRequestToolExposureCheckpoint(req),
    serverResolvedProviderReplayCheckpoints: getServerResolvedProviderReplayCheckpoints({
      forwardedProps: req.forwardedProps,
      serverResolvedProviderReplayCheckpoints: req.serverResolvedProviderReplayCheckpoints,
      serverEnvelopeVerified: req.serverEnvelopeVerified === true,
    }),
    providerReplayCheckpointEmissionEnabled: context.providerReplayCheckpointEmissionEnabled,
    ...(context.runtimeObservationCaptureOptIn
      ? { runtimeObservationCaptureOptIn: context.runtimeObservationCaptureOptIn }
      : {}),
    // Sourced from the verified run-event token, never from forwardedProps, so
    // it is trusted on the durable-chat path without trusting that body.
    ...(req.serverResolvedIntegrationToolNames?.length
      ? { serverResolvedIntegrationToolNames: req.serverResolvedIntegrationToolNames }
      : {}),
    agentConfig,
    apiUrl: config.VERYFRONT_API_URL,
    abortSignal: preparationSignal,
    logger: context.infrastructure.logger,
    rootRun: {
      instrumentation: {
        trace: context.trace,
        setTraceAttributes: context.infrastructure.setActiveSpanAttributes,
        debug: (message, metadata) => context.infrastructure.logger.debug(message, metadata),
        warn: (message, metadata) => context.infrastructure.logger.warn(message, metadata),
        error: (message, metadata) => context.infrastructure.logger.error(message, metadata),
      },
    },
    fetchSteering: (steeringInput) => {
      if (req.durableRootRun && req.projectId) {
        preload = preloadHostedCatalog({
          request: req,
          branchId: steeringInput.branchId,
          server: resolveMcpServers(context.options, agentConfig)[0],
          apiMcpUrl: config.VERYFRONT_MCP_URL,
          factory: getRemoteToolSourceFactory(context),
          signal: preparationSignal,
          trace: context.trace,
        });
      }
      return fetchProjectSteering(context, steeringInput);
    },
    buildInstructions: buildInteractiveVeryfrontCloudRuntimeInstructions,
    contextBudget: createHostedChatContextBudgetOptions(
      context,
      req,
      agentConfig,
      preparationSignal,
    ),
    createRuntime: (creationOptions, catalogWait) =>
      context.trace("chat.createRuntime", () => {
        const options = { ...creationOptions, userId: req.userId };
        inheritHostedAgentPauseCapability(options, creationOptions);
        inheritHostedToolRunAuthorization(options, creationOptions);
        return createAgentRuntime(
          context,
          options,
          resolveModelRuntime ? { resolveModelRuntime } : undefined,
          req,
          preload,
          catalogWait,
        );
      }),
  }).then(async (result) => {
    await preload?.finish().catch(logReleaseFailure);
    return result;
  }, async (error) => {
    await preload?.abandon().catch(logReleaseFailure);
    throw error;
  });

  function logReleaseFailure() {
    context.infrastructure.logger.warn("Failed to release unused API catalog source");
  }

  recordPreparedChatExecution(context, {
    conversationId,
    projectId,
    userId,
    agentId: agentConfig.id,
    agentName: agentConfig.name,
    modelId,
    runId: rootRunContext.durableRootRun?.runId,
    upstreamParentConversationId,
    upstreamParentRunId,
    spawnedFromToolCallId,
    runtimeKind,
    forwardedProps: req.forwardedProps,
    projectServiceTraceAttributes,
  });

  return {
    config,
    agent,
    agentId: agentConfig.id,
    runtimeKind,
    modelId,
    cleanup,
    messages: effectiveMessages,
    finalMessages,
    conversationId,
    authToken,
    projectId,
    userId,
    rootRunContext,
    upstreamParentConversationId,
    upstreamParentRunId,
    spawnedFromToolCallId,
    traceAttributes: {
      ...projectServiceTraceAttributes,
      ...buildScheduleTraceAttributes(req.forwardedProps),
    },
  };
}

/** Prepares the chat execution, running within the project agent runtime. */
export async function prepareChatExecution(
  context: NodeVeryfrontCloudAgentServiceContext,
  req: ParsedHostedChatRequest,
): Promise<NodeVeryfrontCloudAgentServicePreparedExecution> {
  return await runWithProjectAgentRuntime(
    getProjectAgentRuntime(context),
    () => prepareChatExecutionWithinProjectRuntime(context, req),
  );
}

/** Creates the prepared execution runtime options for streaming and detached runs. */
export function createPreparedExecutionRuntimeOptions(
  context: NodeVeryfrontCloudAgentServiceContext,
  config: AgentServiceRuntimeConfig,
) {
  return createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
    apiUrl: config.VERYFRONT_API_URL,
    tracer: context.infrastructure.tracer,
    trace: context.trace,
    traceStream: (operation) => context.infrastructure.tracer.trace("chat.stream", operation),
    logger: context.infrastructure.logger,
    setActiveSpanAttributes: context.infrastructure.setActiveSpanAttributes,
  });
}

function resolveAgentServiceRuntimeName(): string {
  if (Reflect.get(globalThis, "Bun")) {
    return "bun";
  }
  if (Reflect.get(globalThis, "Deno")) {
    return "deno";
  }
  return "node";
}

function getAgentServiceVersion(
  context: NodeVeryfrontCloudAgentServiceContext,
): string | undefined {
  return context.options.env?.npm_package_version;
}

/**
 * The registration lifecycle of a hosted service. A launch that never served
 * stops heartbeating without removing the registration: a launch that failed
 * beside a running one would otherwise remove the running one's registration.
 */
export type ControlPlaneRegistrationLifecycle = AgentServiceServerLifecycle & {
  stopForStartupFailure: () => void | Promise<void>;
};

/** Creates and starts the control plane registration lifecycle if enabled. */
export async function createControlPlaneRegistrationLifecycle(
  context: NodeVeryfrontCloudAgentServiceContext,
): Promise<ControlPlaneRegistrationLifecycle | undefined> {
  const config = context.infrastructure.getConfig();
  const registrationInput = await resolveAgentServiceRegistrationInput({
    config,
    serviceName: context.options.serviceName,
    agentId: getDefaultAgentId(context),
    version: getAgentServiceVersion(context),
    runtime: resolveAgentServiceRuntimeName(),
  });

  if (!registrationInput) {
    return undefined;
  }

  if (!context.options.runtimeSource) {
    throw new Error(
      "runtimeSource is required when agent service control-plane registration is enabled.",
    );
  }

  try {
    const model = getResolvedAgentConfig(context).model;
    const lifecycle = await createAgentServiceRegistrationLifecycle({
      ...registrationInput,
      ...(model && model.length <= 256 ? { agentModel: model } : {}),
      logger: context.infrastructure.logger,
    });
    return {
      // A key shared with another instance still serves that instance, so only
      // an instance-scoped registration is removed on shutdown.
      stop: () => registrationInput.instanceScopedKey ? lifecycle.deregister() : lifecycle.stop(),
      stopForStartupFailure: () => lifecycle.stop(),
    };
  } catch (error) {
    if (config.VERYFRONT_AGENT_SERVICE_REGISTRATION === "enabled") {
      throw error;
    }

    context.infrastructure.logger.warn("Agent service registration skipped", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** Builds the full CreateAgentServiceRuntimeOptions for the cloud agent service. */
export function createNodeVeryfrontCloudAgentServiceRuntimeOptions(
  context: NodeVeryfrontCloudAgentServiceContext,
): CreateAgentServiceRuntimeOptions<NodeVeryfrontCloudAgentServicePreparedExecution> {
  return {
    serviceName: context.options.serviceName,
    deploymentArtifact: context.options.deploymentArtifact,
    runtimeSource: context.options.runtimeSource,
    forwardedConfigNamespace: context.options.forwardedConfigNamespace ??
      DEFAULT_FORWARDED_CONFIG_NAMESPACE,
    getConfig: context.infrastructure.getConfig,
    getAgentConfig: () => getResolvedAgentConfig(context),
    tracker: context.tracker,
    prepareExecution: (request) => prepareChatExecution(context, request),
    streamExecutionToAgUiResponse: (execution) =>
      streamPreparedHostedChatExecutionToAgUiResponse({
        execution,
        runtime: createPreparedExecutionRuntimeOptions(context, execution.config),
      }),
    startDetachedExecution: ({ execution, abortSignal }) =>
      runPreparedHostedChatExecutionDetached({
        execution: {
          ...execution,
          abortSignal,
        },
        runtime: createPreparedExecutionRuntimeOptions(context, execution.config),
      }),
    cleanupExecution: async ({ execution, runId, conversationId }) => {
      await execution.cleanup().catch((error) => {
        context.infrastructure.logger.error(
          "Detached durable run cleanup failed after duplicate start",
          {
            runId,
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      });
    },
    setActiveSpanAttributes: context.infrastructure.setActiveSpanAttributes,
    trace: context.trace,
    logger: context.infrastructure.logger,
    drainTimeoutMs: context.options.drainTimeoutMs ?? 15_000,
  };
}

/** Public type alias for the prepared execution type. */
export type { NodeVeryfrontCloudAgentServicePreparedExecution as PreparedExecution };
