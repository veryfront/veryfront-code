import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import type { AgentSystem } from "../types.ts";
import {
  listProjectScopedRemoteToolNames,
  type ProjectScopedRemoteToolOptions,
} from "#veryfront/tool";
import type {
  DefaultHostedChatRuntimeSystemRefreshInput,
  DefaultHostedChatRuntimeTaskContext,
} from "./default-chat-runtime.ts";
import type { HostedChatRuntimePreparationSteering } from "./chat-preparation.ts";
import type { RuntimeAgentMarkdownDefinition } from "../runtime/agent-definition.ts";
import {
  resolveRuntimeSkillSelectorSnapshotForAgent,
  type RuntimeSkillDefinition,
} from "../runtime/skill-metadata.ts";
import { selectProviderCompatibleToolNames } from "../runtime/provider-tool-compat.ts";
import { flattenSystemInstructions, withRuntimeToolInventory } from "../runtime/tool-inventory.ts";
import { TOOL_CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME } from "../runtime/tool-exposure.ts";
import { isLoadSkillToolName } from "../runtime/skill-policy-enforcement.ts";
import { isRuntimeProviderSchemaHiddenTool } from "../runtime/local-tool.ts";
import type { HostedChatRuntimeInstructionsInput } from "./chat-preparation.ts";
import { resolveHostedRuntimeSkillLoaderToolName } from "./cloud-runtime-system-messages.ts";
import {
  assertResolvedSkillSelector,
  createNoneSkillSelectorSnapshot,
  type ResolvedSkillSelectorPolicy,
  type SkillSelector,
  skillSelectorPolicyToSelector,
} from "#veryfront/skill/selector.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

/** Public API contract for default hosted project steering refresh logger. */
export type DefaultHostedProjectSteeringRefreshLogger = {
  error(message: string, metadata?: Record<string, unknown>): void;
};

/** Public API contract for default hosted project steering refresh lookup. */
export type DefaultHostedProjectSteeringRefreshLookup = {
  projectId: string;
  authToken: string;
  branchId?: string | null;
};

/** Public API contract for default hosted project steering fetchers. */
export type DefaultHostedProjectSteeringFetchers = {
  fetchProjectInstructions: (
    lookup: DefaultHostedProjectSteeringRefreshLookup,
  ) => Promise<string>;
  fetchSkills: (
    lookup: DefaultHostedProjectSteeringRefreshLookup,
  ) => Promise<RuntimeSkillDefinition[]>;
};

/** Options accepted by create default hosted project steering refresh. */
export type CreateDefaultHostedProjectSteeringRefreshOptions =
  & DefaultHostedProjectSteeringFetchers
  & {
    buildInstructions: (
      input: HostedChatRuntimeInstructionsInput<RuntimeAgentMarkdownDefinition>,
    ) => string | ChatSystemMessage[];
    projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
    logger?: DefaultHostedProjectSteeringRefreshLogger;
  };

/** Input payload for fetch default hosted project steering. */
export type FetchDefaultHostedProjectSteeringInput =
  & DefaultHostedProjectSteeringFetchers
  & {
    projectId: string | null;
    authToken: string;
    branchId?: string | null;
    trace?: <TResult>(
      operationName: string,
      operation: () => Promise<TResult>,
    ) => Promise<TResult>;
    traceOperationName?: string;
  };

/** Fetch default hosted project steering helper. */
export async function fetchDefaultHostedProjectSteering(
  input: FetchDefaultHostedProjectSteeringInput,
): Promise<HostedChatRuntimePreparationSteering> {
  const projectId = input.projectId;

  if (!projectId) {
    return { instructions: "", skills: [] };
  }

  const fetchSteering = async () => {
    const [instructions, skills] = await Promise.all([
      input.fetchProjectInstructions({
        projectId,
        authToken: input.authToken,
        branchId: input.branchId,
      }),
      input.fetchSkills({
        projectId,
        authToken: input.authToken,
        branchId: input.branchId,
      }),
    ]);

    return {
      instructions,
      skills,
    };
  };

  if (!input.trace) {
    return await fetchSteering();
  }

  return await input.trace(
    input.traceOperationName ?? "agent.fetchProjectSteering",
    fetchSteering,
  );
}

function getActiveProjectId(taskContext: DefaultHostedChatRuntimeTaskContext): string | null {
  return taskContext.projectId || null;
}

function getActiveBranchId(taskContext: DefaultHostedChatRuntimeTaskContext): string | null {
  return taskContext.branchId ?? null;
}

async function fetchProjectInstructionsWithFallback(input: {
  options: CreateDefaultHostedProjectSteeringRefreshOptions;
  taskContext: DefaultHostedChatRuntimeTaskContext;
  projectId: string;
  branchId: string | null;
  initialProjectInstructions: string;
}): Promise<string> {
  try {
    return await input.options.fetchProjectInstructions({
      projectId: input.projectId,
      authToken: input.taskContext.authToken,
      branchId: input.branchId,
    });
  } catch (error) {
    input.options.logger?.error(
      "Refreshing project instructions failed during hosted runtime steering update",
      {
        projectId: input.projectId,
        branchId: input.branchId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return input.initialProjectInstructions;
  }
}

async function fetchSkillsWithFallback(input: {
  options: CreateDefaultHostedProjectSteeringRefreshOptions;
  taskContext: DefaultHostedChatRuntimeTaskContext;
  projectId: string;
  branchId: string | null;
  initialSkills: RuntimeSkillDefinition[];
}): Promise<RuntimeSkillDefinition[]> {
  try {
    return await input.options.fetchSkills({
      projectId: input.projectId,
      authToken: input.taskContext.authToken,
      branchId: input.branchId,
    });
  } catch (error) {
    input.options.logger?.error(
      "Refreshing skills failed during hosted runtime steering update",
      {
        projectId: input.projectId,
        branchId: input.branchId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return input.initialSkills;
  }
}

function resolveRefreshedSkillSnapshot(input: {
  skills: readonly RuntimeSkillDefinition[];
  agentId: string;
  selector: SkillSelector;
  policy: ResolvedSkillSelectorPolicy | undefined;
}) {
  if (!input.policy) {
    if (
      input.selector === false ||
      (Array.isArray(input.selector) && input.selector.length === 0)
    ) {
      return createNoneSkillSelectorSnapshot<RuntimeSkillDefinition>();
    }

    return resolveRuntimeSkillSelectorSnapshotForAgent({
      skills: input.skills,
      agentId: input.agentId,
      selector: Array.isArray(input.selector) ? [...input.selector] : input.selector,
    });
  }

  if (input.policy.kind === "all-visible") {
    return resolveRuntimeSkillSelectorSnapshotForAgent({
      skills: input.skills,
      agentId: input.agentId,
      selector: input.policy.source === "true" ? true : undefined,
    });
  }

  if (input.policy.kind === "none") {
    return createNoneSkillSelectorSnapshot<RuntimeSkillDefinition>(input.policy);
  }

  return resolveRuntimeSkillSelectorSnapshotForAgent({
    skills: input.skills,
    agentId: input.agentId,
    selector: skillSelectorPolicyToSelector(input.policy),
  });
}

function filterProviderVisibleLocalToolNames(input: {
  toolNames: readonly string[];
  runtimeTools: DefaultHostedChatRuntimeSystemRefreshInput["toolAssembly"]["runtimeTools"];
}): string[] {
  return input.toolNames.filter((toolName) =>
    !isRuntimeProviderSchemaHiddenTool(input.runtimeTools[toolName])
  );
}

/** Create default hosted project steering refresh. */
export function createDefaultHostedProjectSteeringRefresh(
  options: CreateDefaultHostedProjectSteeringRefreshOptions,
): (input: DefaultHostedChatRuntimeSystemRefreshInput) => Promise<AgentSystem> {
  return async (input) => {
    const projectId = getActiveProjectId(input.taskContext);
    const branchId = getActiveBranchId(input.taskContext);
    const initialProjectInstructions = input.liveProjectSteering.initialProjectInstructions ?? "";
    const initialSkills = input.liveProjectSteering.initialSkills ?? [];

    const [projectInstructions, skills, remoteToolNames] = await Promise.all([
      projectId
        ? fetchProjectInstructionsWithFallback({
          options,
          taskContext: input.taskContext,
          projectId,
          branchId,
          initialProjectInstructions,
        })
        : Promise.resolve(""),
      projectId
        ? fetchSkillsWithFallback({
          options,
          taskContext: input.taskContext,
          projectId,
          branchId,
          initialSkills,
        })
        : Promise.resolve([]),
      listProjectScopedRemoteToolNames(input.toolAssembly.remoteToolSources, {
        sourceIntegrationPolicy: input.toolAssembly.sourceIntegrationPolicy,
        projectId,
        projectScopedRemoteToolOptions: options.projectScopedRemoteToolOptions,
      }),
    ]);

    const skillSelectorSnapshot = resolveRefreshedSkillSnapshot({
      skills,
      agentId: input.liveProjectSteering.agent.id,
      selector: input.liveProjectSteering.agent.skills,
      policy: input.taskContext.skillSelectorPolicy ??
        input.liveProjectSteering.skillSelectorPolicy,
    });
    assertResolvedSkillSelector(skillSelectorSnapshot);
    input.taskContext.availableSkillIds = skillSelectorSnapshot.allowedSkillIds;
    input.taskContext.skillSelectorPolicy = skillSelectorSnapshot.policy;
    input.taskContext.skillSourcePaths =
      Object.keys(skillSelectorSnapshot.skillSourcePaths).length > 0
        ? skillSelectorSnapshot.skillSourcePaths
        : undefined;
    const providerVisibleLocalToolNames = filterProviderVisibleLocalToolNames({
      toolNames: input.toolAssembly.localToolNames,
      runtimeTools: input.toolAssembly.runtimeTools,
    });
    const allToolNames = [
      ...new Set([
        ...providerVisibleLocalToolNames,
        ...remoteToolNames,
        ...input.toolAssembly.providerToolNames,
      ]),
    ].sort(compareStrings);
    const toolNames = selectProviderCompatibleToolNames(allToolNames, {
      ...(input.toolAssembly.toolSchemaTarget ?? { model: input.taskContext.model }),
      reservedToolSlots: input.toolAssembly.reservedToolSlots,
      requiredToolNames: providerVisibleLocalToolNames,
    });
    const previousModelVisibleToolNames = input.toolAssembly.modelVisibleToolNames;
    const requiredBootstrapToolNames = (previousModelVisibleToolNames ?? toolNames).filter(
      isLoadSkillToolName,
    );
    // Deferred mode authorizes the whole catalog, so check membership and
    // deferred availability before the provider schema cap, as the assembly does.
    const refreshedToolNames = new Set(allToolNames);
    // Startup schemas the assembly already showed (such as knowledge search)
    // stay listed while the refreshed catalog still authorizes them.
    const retainedStartupToolNames = previousModelVisibleToolNames === undefined
      ? []
      : previousModelVisibleToolNames.filter((toolName) =>
        !isLoadSkillToolName(toolName) &&
        toolName !== TOOL_SEARCH_TOOL_NAME && toolName !== TOOL_CALL_TOOL_NAME &&
        refreshedToolNames.has(toolName)
      );
    const hasDeferredToolsBeyond = (bootstrap: ReadonlySet<string>) =>
      allToolNames.some((toolName) => {
        if (bootstrap.has(toolName)) return false;
        return !isRuntimeProviderSchemaHiddenTool(input.toolAssembly.runtimeTools[toolName]);
      });
    const startupCandidateToolNames = [
      ...new Set([...requiredBootstrapToolNames, ...retainedStartupToolNames]),
    ];
    const discoverySlotCount = input.toolAssembly.toolLoadingMode === "proxy" ? 3 : 2;
    const selectBootstrapToolNames = (reserveDiscoverySlots: boolean) => [
      ...new Set([
        ...requiredBootstrapToolNames,
        ...selectProviderCompatibleToolNames(startupCandidateToolNames, {
          ...(input.toolAssembly.toolSchemaTarget ?? { model: input.taskContext.model }),
          requiredToolNames: requiredBootstrapToolNames,
          // Retained startup schemas are best effort: like the assembly, keep
          // slots for tool search and one discovered schema so every authorized
          // deferred tool stays reachable. Tool search wins when both cannot fit.
          reservedToolSlots: (input.toolAssembly.reservedToolSlots ?? 0) +
            (input.toolAssembly.toolLoadingMode === "proxy" || reserveDiscoverySlots
              ? discoverySlotCount
              : 0),
        }),
      ]),
    ];
    const reserveDiscoverySlots = hasDeferredToolsBeyond(new Set(startupCandidateToolNames));
    let bootstrapToolNames = selectBootstrapToolNames(reserveDiscoverySlots);
    if (!reserveDiscoverySlots && bootstrapToolNames.length < startupCandidateToolNames.length) {
      // A dropped startup schema is itself deferred now, so tool search needs room.
      bootstrapToolNames = selectBootstrapToolNames(true);
    }
    const hasDeferredTools = hasDeferredToolsBeyond(new Set(bootstrapToolNames));
    const discoveryToolNames = input.toolAssembly.toolLoadingMode === "proxy"
      ? [TOOL_CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME]
      : [];
    if (input.toolAssembly.toolLoadingMode !== "proxy" && hasDeferredTools) {
      discoveryToolNames[discoveryToolNames.length] = TOOL_SEARCH_TOOL_NAME;
    }
    const modelVisibleToolNames = input.toolAssembly.toolLoadingMode !== "eager"
      ? [
        ...bootstrapToolNames,
        ...discoveryToolNames,
      ].sort(compareStrings)
      : toolNames;
    input.taskContext.availableToolNames = modelVisibleToolNames;
    const promptSkills = modelVisibleToolNames.some(isLoadSkillToolName)
      ? skillSelectorSnapshot.definitions
      : [];

    const refreshedInstructions = options.buildInstructions({
      agentConfig: input.liveProjectSteering.agent,
      projectId,
      branchId,
      environmentContext: input.liveProjectSteering.environmentContext,
      instructions: projectInstructions,
      skills: promptSkills,
      availableToolNames: modelVisibleToolNames,
      skillLoaderToolName: resolveHostedRuntimeSkillLoaderToolName(modelVisibleToolNames),
    });

    const instructionsWithToolInventory = withRuntimeToolInventory(
      refreshedInstructions,
      modelVisibleToolNames,
      [],
      { proxy: input.toolAssembly.toolLoadingMode === "proxy" },
    );
    return typeof refreshedInstructions === "string"
      ? flattenSystemInstructions(instructionsWithToolInventory)
      : instructionsWithToolInventory;
  };
}
