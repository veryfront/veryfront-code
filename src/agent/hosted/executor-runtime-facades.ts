import { readToolApprovalMetadata } from "#veryfront/tool/approval.ts";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import type { ExecutorChannel } from "../executor/channel.ts";
import type { HostToolSet } from "#veryfront/tool/host-tools.ts";
import type {
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool/types.ts";
import { revokeModelRuntimeResolver } from "../runtime/model-transport.ts";
import type { ExecutorRuntimeFacades } from "./executor-runtime-prepare.ts";
import type { ExecutorRuntimeInstall } from "./executor-runtime-install-schema.ts";
import {
  createExecutorModelRuntimeResolver,
  loadExecutorModelCatalog,
} from "./executor-model-bridge.ts";
import {
  forgetReceivedVeryfrontCloudCatalog,
  type VeryfrontCloudCatalogScopeKey,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { createExecutorRemoteToolSources } from "./executor-tool-remote-facade.ts";
import { createExecutorPersistenceFacades } from "./executor-persistence-bridge.ts";
import { readExecutorInitialCheckpoints } from "./executor-checkpoint-state.ts";
import type { ExecutorToolLimits } from "./executor-tool-schema.ts";
import { EXECUTOR_TOOL_LIMITS } from "#veryfront/agent/hosted/executor-tool-schema.ts";
import { copyPrivateSet, createPrivateSet } from "#veryfront/security/private-set.ts";

const objectHasOwn = Object.hasOwn;

/** Executor-local capability views; cleanup revokes these views, never their shared channel. */
export async function createExecutorRuntimeFacades(options: {
  input: ExecutorRuntimeInstall;
  channel: ExecutorChannel;
  signal: AbortSignal;
  toolLimits?: Partial<ExecutorToolLimits>;
  /** Explicit trusted source slots allowed to receive per-call project skill data. */
  projectContextSources?: ReadonlySet<string>;
}): Promise<ExecutorRuntimeFacades> {
  const { input, channel } = options;
  const projectContextSources = options.projectContextSources
    ? copyPrivateSet(options.projectContextSources, EXECUTOR_TOOL_LIMITS.maxSources)
    : createPrivateSet<string>();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, channel.signal, lifetime.signal]);
  const allowedModelIds = new Set(input.grant.models.map((model) => model.id));
  const resolveModelRuntime = await createExecutorModelRuntimeResolver({
    channel,
    allowedModelIds,
    signal,
  });
  let catalogScopeKey: VeryfrontCloudCatalogScopeKey | undefined;
  const forgetCatalog = () => {
    if (catalogScopeKey) forgetReceivedVeryfrontCloudCatalog(catalogScopeKey);
    catalogScopeKey = undefined;
  };
  // The broker loads the served catalog with the run's credentials and returns
  // only the granted models' facts; this executor never holds the credential.
  async function loadModelCatalog(callSignal: AbortSignal) {
    signal.throwIfAborted();
    const key = await loadExecutorModelCatalog({
      channel,
      allowedModelIds,
      signal: AbortSignal.any([signal, callSignal]),
    });
    forgetCatalog();
    if (signal.aborted) {
      if (key) forgetReceivedVeryfrontCloudCatalog(key);
      signal.throwIfAborted();
    }
    catalogScopeKey = key;
    return key;
  }
  function cleanup(): Promise<void> {
    revokeModelRuntimeResolver(resolveModelRuntime);
    lifetime.abort();
    forgetCatalog();
    return Promise.resolve();
  }
  /**
   * The source's metadata an approval reads, kept on the tool as it is when the tool runs locally: the hints an agent's
   * `destructive` rule matches (only boolean hints pass) and the title the checker sees.
   */
  function approvalMetadata(
    definition: ToolDefinition,
  ): {
    mcp?: {
      title?: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    };
  } {
    const annotations = definition.annotations;
    const title = objectHasOwn(definition, "title") && typeof definition.title === "string"
      ? definition.title
      : undefined;
    const readOnlyHint = annotations?.readOnlyHint;
    const destructiveHint = annotations?.destructiveHint;
    const hints = {
      ...(typeof readOnlyHint === "boolean" ? { readOnlyHint } : {}),
      ...(typeof destructiveHint === "boolean" ? { destructiveHint } : {}),
    };
    const hasHints = Object.keys(hints).length > 0;
    if (title === undefined && !hasHints) return {};
    return {
      mcp: {
        ...(title === undefined ? {} : { title }),
        ...(hasHints ? { annotations: hints } : {}),
      },
    };
  }
  function buildHostTools(
    source: RemoteToolSource,
    definitions: readonly ToolDefinition[],
  ): HostToolSet {
    const tools: HostToolSet = Object.create(null);
    for (const definition of definitions) {
      const alias = input.hostToolAliases?.find((entry) =>
        entry.sourceId === source.id && entry.toolName === definition.name
      );
      tools[definition.name] = {
        id: definition.name,
        ...(alias ? { ownerAgentId: alias.ownerAgentId, shortName: alias.shortName } : {}),
        title: definition.title,
        description: definition.description,
        discovery: readToolDiscoveryMetadata(definition),
        inputSchemaJson: definition.parameters,
        ...(definition.outputSchema === undefined
          ? {}
          : { outputSchemaJson: definition.outputSchema }),
        ...approvalMetadata(definition),
        // The project asks for its tool's own approval; the host learns of it to combine agent rules with it.
        ...(definition.approval
          ? { sourceApproval: readToolApprovalMetadata(definition.approval, definition.name) }
          : {}),
        async execute(args: unknown, context?: ToolExecutionContext) {
          signal.throwIfAborted();
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            throw new TypeError("Invalid executor tool arguments");
          }
          return await source.executeTool(
            definition.name,
            args as Record<string, unknown>,
            context,
          );
        },
      };
    }
    for (const entry of input.platformHostTools ?? []) {
      const tool = tools[entry.toolName];
      if (entry.sourceId === source.id && tool) markTrustedHostToolProvenance(tool);
    }
    return tools;
  }

  function snapshotSourceGrants() {
    const hostIds = new Set(input.grant.hostToolFacadeIds);
    const remoteIds = new Set(input.grant.remoteToolSourceIds);
    const expected = new Set([...hostIds, ...remoteIds]);
    if (expected.size !== hostIds.size + remoteIds.size) {
      throw new TypeError("Ambiguous executor tool source grant");
    }
    for (const id of projectContextSources) {
      if (!expected.has(id)) throw new TypeError("Project context source is unavailable");
    }
    return { remoteIds, expected };
  }

  try {
    signal.throwIfAborted();
    const { remoteIds, expected } = snapshotSourceGrants();
    const sources = expected.size
      ? await createExecutorRemoteToolSources({
        channel,
        signal,
        limits: options.toolLimits,
        projectContextSources,
      })
      : [];
    if (
      sources.length !== expected.size ||
      new Set(sources.map((source) => source.id)).size !== expected.size ||
      sources.some((source) => !expected.has(source.id))
    ) throw new TypeError("Executor tool sources do not match installation");
    const hostTools = new Map<string, HostToolSet>();
    const remoteToolSources = new Map<string, RemoteToolSource>();
    for (const source of sources) {
      if (remoteIds.has(source.id)) {
        if (input.platformToolSourceIds?.includes(source.id)) markTrustedPlatformSource(source);
        remoteToolSources.set(source.id, source);
        continue;
      }
      const definitions = await source.listTools({ abortSignal: signal });
      const tools = buildHostTools(source, definitions);
      hostTools.set(source.id, tools);
    }
    const persistence = createExecutorPersistenceFacades({
      ...await readExecutorInitialCheckpoints({
        channel,
        signal,
        capabilityIds: input.capabilities.persistence,
      }),
      channel,
      signal,
      capabilityIds: input.capabilities.persistence,
    });
    const state = input.capabilities.projectSteering || input.capabilities.conversationUserText
      ? (await import("./executor-state-bridge.ts")).createExecutorStateFacades({
        channel,
        capabilityIds: {
          projectSteering: input.capabilities.projectSteering,
          conversationUserText: input.capabilities.conversationUserText,
        },
        agentId: input.grant.agentId,
        projectId: input.grant.execution.projectId,
        branchId: input.grant.execution.branchId,
        signal,
      })
      : {};
    signal.throwIfAborted();
    return {
      resolveModelRuntime,
      loadModelCatalog,
      hostTools,
      remoteToolSources,
      ...persistence,
      ...state,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
