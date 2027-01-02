import { withCallerStreamMasking } from "#veryfront/agent/agent-security-config.ts";
import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import type { AgentConfig } from "../types.ts";
import {
  reservedRenamedPlatformToolNames,
  resolveRenamedPlatformSelector,
} from "#veryfront/tool/platform-tool-renames.ts";
import { inheritHostedToolApprovalCapability } from "./tool-approval-capability.ts";
import { registerHostedToolRunAuthorization } from "./tool-run-authorization.ts";
import { getToolResultReaderReservedToolSlots } from "#veryfront/agent/runtime/tool-result-context.ts";
import { retainTrustedSkillLoaderAliases } from "../platform-host-tools.ts";
import {
  createLivePlatformMcpSource,
  withPlatformMcpPolicyAliases,
} from "../platform-mcp-tool-source.ts";
import { getHostedAgentPauseCreationOptions } from "./manual-pause-credential.ts";
import { getPrivateAsyncIterator } from "#veryfront/security/private-iterator.ts";
import {
  forEachPrivateArray,
  mapPrivateArray,
  slicePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import {
  chainPrivatePromise as chain,
  createPrivateDeferred,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  isVeryfrontCloudAnthropicSurfaceModel,
  resolveVeryfrontCloudModelThinking,
  resolveVeryfrontCloudReasoningOption,
  resolveVeryfrontCloudThinkingProviderOptions,
  VERYFRONT_CLOUD_MODEL_PREFIX,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import {
  runWithVeryfrontCloudContext,
  runWithVeryfrontCloudContextAsync,
} from "#veryfront/provider/veryfront-cloud/context.ts";
import { getExecutorModelAdditiveReasoningTokens } from "#veryfront/agent/hosted/executor-model-grant.ts";
import type { HostToolSet, RemoteToolSource, ToolDefinition } from "#veryfront/tool";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import type { AgentSystem } from "#veryfront/agent/types.ts";
import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverRevoker,
  revokeModelRuntimeResolver,
} from "#veryfront/agent/runtime/model-transport.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "#veryfront/agent/mcp-tool-policy.ts";
import { getProviderNativeToolNames } from "#veryfront/agent/runtime/provider-native-tool-inventory.ts";
import { resolveProviderToolSchemaTarget } from "#veryfront/agent/runtime/model-resolution.ts";
import {
  applyClosedRuntimeToolSelector,
  type RuntimeAgentMarkdownDefinition,
  type RuntimeAgentThinkingConfig,
} from "#veryfront/agent/runtime/agent-definition.ts";
import {
  type ExecutorBinding,
  getExecutorBindingSchema,
} from "#veryfront/agent/executor/protocol.ts";
import type {
  ExecutorOperation,
  ExecutorOperationContext,
} from "#veryfront/agent/executor/channel.ts";
import {
  type ExecutorDiscoverySource,
  getExecutorAgentDescribeResultSchema,
  getExecutorDiscoverySourceSchema,
  parseDiscoveryData,
} from "#veryfront/agent/hosted/executor-discovery-schema.ts";
import { verifyHostedRuntimeSourceBinding } from "#veryfront/agent/hosted/runtime-source-binding.ts";
import {
  isHostedToolSelectionClosed,
  resolveHostedRuntimeAllowedProviderTools,
  resolveHostedRuntimeAllowedTools,
} from "#veryfront/agent/hosted/runtime-request-config.ts";
import { resolveHostedRuntimeAllowedToolNames } from "#veryfront/agent/hosted/runtime-essential-tools.ts";
import {
  executorAgentFailureCode,
  executorAgentJson,
} from "#veryfront/agent/hosted/executor-agent-schema.ts";
import { createExecutorAgentOperations } from "#veryfront/agent/hosted/executor-agent-bridge.ts";
import { createHostedChatRuntimeDataStream } from "#veryfront/agent/hosted/chat-runtime-agent-adapter.ts";
import {
  createPreparedHostedRuntimeAgent,
  incrementSteeringRevision,
  type PreparedHostedRuntimeAgentOptions,
  scopeHostedRuntimeToolResults,
} from "#veryfront/agent/hosted/default-chat-runtime.ts";
import {
  type HostedKnowledgeExecutionContext,
  prepareFacadedHostedChatRuntimeToolAssembly,
  resolveOwnerScopedToolNames,
} from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";
import type {
  HostedChatRuntimeCreationOptions,
  HostedChatRuntimeProjectSteering,
} from "#veryfront/agent/hosted/chat-runtime-contract.ts";
import { resolveRuntimeSkillSelectorForAgent } from "#veryfront/agent/runtime/skill-metadata.ts";
import {
  applyDefaultResearchArtifactPath,
  shouldRetryCreateResearchArtifactAsUpdate,
} from "#veryfront/agent/artifacts/default-research-artifact-support.ts";
import {
  buildInteractiveVeryfrontCloudRuntimeInstructions,
  resolveHostedRuntimeSkillLoaderToolName,
} from "#veryfront/agent/hosted/cloud-runtime-system-messages.ts";
import { renderVeryfrontDocsOrigin } from "#veryfront/agent/hosted/docs-origin.ts";
import {
  type ExecutorRuntimeGrantData,
  ExecutorRuntimePreparationError,
  type ExecutorRuntimePrepareRequest,
  getExecutorRuntimeGrantDataSchema,
  getExecutorRuntimePrepareRequestSchema,
  getExecutorRuntimeSteeringSchema,
  parseRuntimePreparationData,
} from "#veryfront/agent/hosted/executor-runtime-prepare-schema.ts";
import { isKnowledgeEnabled } from "#veryfront/agent/runtime/knowledge-tools.ts";

const apply = Reflect.apply;
const mapGet = Map.prototype.get;
const mapHas = Map.prototype.has;
const mapSet = Map.prototype.set;
const hasOwn = Object.hasOwn;
const objectSetPrototypeOf = Object.setPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const objectEntries = Object.entries;
const arrayIncludes = Array.prototype.includes;
const stringStartsWith = String.prototype.startsWith;
const stringIndexOf = String.prototype.indexOf;
const arrayIsArray = Array.isArray;
const abortController = AbortController.prototype.abort;
const abortSignalAny = AbortSignal.any;
const AbortSignalConstructor = AbortSignal;
const mathMin = Math.min;
const numberIsSafeInteger = Number.isSafeInteger;
const addEventListener = EventTarget.prototype.addEventListener;
const removeEventListener = EventTarget.prototype.removeEventListener;
const iteratorSymbol = Symbol.iterator;
const FRAMEWORK_KNOWLEDGE_TOOL_NAME = "veryfront__search_knowledge";
const EMPTY_SKILL_MANIFEST_TOOL_NAMES = [
  "load_skill",
  "load_skill_reference",
  "execute_skill_script",
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
  "veryfront__execute_skill_script",
] as const;

function combineSignals(...signals: AbortSignal[]): AbortSignal {
  const inputs = createPrivateSet(signals);
  defineOwnDataProperty(signals, iteratorSymbol, () => inputs.values());
  return apply(abortSignalAny, AbortSignalConstructor, [signals]) as AbortSignal;
}

function filter<T>(values: readonly T[], predicate: (value: T) => boolean): T[] {
  const filtered: T[] = [];
  for (let index = 0; index < values.length; index++) {
    const value = values[index] as T;
    if (!predicate(value)) continue;
    defineOwnDataProperty(
      filtered,
      filtered.length,
      value,
      { enumerable: true, configurable: true, writable: true },
    );
  }
  return filtered;
}
function includes<T>(values: readonly T[], value: T): boolean {
  return apply(arrayIncludes, values, [value]) as boolean;
}
function startsWith(value: string, prefix: string): boolean {
  return apply(stringStartsWith, value, [prefix]) as boolean;
}

function privateMapGet<K, V>(map: ReadonlyMap<K, V>, key: K): V | undefined {
  return apply(mapGet, map, [key]) as V | undefined;
}
function privateMapHas<K, V>(map: ReadonlyMap<K, V>, key: K): boolean {
  return apply(mapHas, map, [key]) as boolean;
}
function privateMapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  apply(mapSet, map, [key, value]);
}

function collectUnavailableStudioTools(
  configuredServers: NonNullable<RuntimeAgentMarkdownDefinition["mcpServers"]>,
  effective: ExecutorRuntimeGrantData,
  unavailableNames: ReturnType<typeof createPrivateSet<string>>,
  unavailablePrefixes: ReturnType<typeof createPrivateSet<string>>,
): void {
  for (let index = 0; index < configuredServers.length; index++) {
    const server = configuredServers[index];
    if (server?.kind !== "veryfront-studio" || server.required !== false) continue;
    const sourceId = server.id ?? server.kind;
    if (includes(effective.remoteToolSourceIds, sourceId)) continue;
    const allowedNames = server.toolPolicy?.allow;
    if (allowedNames === undefined) {
      unavailablePrefixes.add("studio_");
      unavailablePrefixes.add("veryfront__studio_");
      continue;
    }
    unavailableNames.add("studio_open_project");
    unavailableNames.add("veryfront__studio_open_project");
    forEachPrivateArray(allowedNames, (toolName) => {
      unavailableNames.add(toolName);
      if (apply(stringIndexOf, toolName, ["__"]) === -1) {
        unavailableNames.add(`veryfront__${toolName}`);
      }
    });
  }
}

function runtimePreparationFailureCode(error: unknown, signal: AbortSignal) {
  const knownFailure = executorAgentFailureCode(error, "EXECUTOR_AGENT_SETUP_FAILED");
  if (signal.aborted) return "ABORTED";
  if (error instanceof ExecutorRuntimePreparationError) return error.code;
  if (knownFailure === "EXECUTOR_AGENT_SETUP_FAILED") return "EXECUTOR_RUNTIME_PREPARATION_FAILED";
  return knownFailure;
}

async function pruneUnavailableOptionalStudioToolNames(
  names: readonly string[],
  definition: RuntimeAgentMarkdownDefinition,
  effective: ExecutorRuntimeGrantData,
  localTools: HostToolSet,
  remoteToolSources: readonly RemoteToolSource[],
  remoteToolCatalogs: Map<RemoteToolSource, Promise<readonly ToolDefinition[]>>,
  signal: AbortSignal,
): Promise<string[]> {
  const configuredServers = definition.mcpServers ?? [];
  const hasFrameworkKnowledgeTool = isKnowledgeEnabled(definition.knowledge);
  const isFrameworkKnowledgeTool = (name: string) =>
    hasFrameworkKnowledgeTool && name === FRAMEWORK_KNOWLEDGE_TOOL_NAME;
  const unavailableNames = createPrivateSet<string>();
  const unavailablePrefixes = createPrivateSet<string>();
  const isUnavailable = (name: string) => {
    if (unavailableNames.has(name)) return true;
    for (const prefix of unavailablePrefixes) {
      if (startsWith(name, prefix)) return true;
    }
    return false;
  };
  collectUnavailableStudioTools(
    configuredServers,
    effective,
    unavailableNames,
    unavailablePrefixes,
  );
  if (unavailableNames.size === 0 && unavailablePrefixes.size === 0) {
    return slicePrivateArray(names);
  }
  const remoteCandidates = filter(
    names,
    (name) =>
      isUnavailable(name) && !hasOwn(localTools, name) &&
      !isFrameworkKnowledgeTool(name),
  );
  if (remoteCandidates.length === 0) return slicePrivateArray(names);
  if (remoteToolSources.length === 0) {
    return filter(
      names,
      (name) =>
        !isUnavailable(name) || hasOwn(localTools, name) ||
        isFrameworkKnowledgeTool(name),
    );
  }

  const remoteCandidateSet = createPrivateSet(remoteCandidates);
  const remoteAvailableNames = createPrivateSet<string>();
  for (let index = 0; index < remoteToolSources.length; index++) {
    const source = remoteToolSources[index];
    if (source === undefined) continue;
    let toolsPromise = privateMapGet(remoteToolCatalogs, source);
    if (toolsPromise === undefined) {
      toolsPromise = observePrivatePromise(
        source.listTools({ ...signalFields(signal) }),
      );
      privateMapSet(remoteToolCatalogs, source, toolsPromise);
    }
    const tools = await observePrivatePromise(toolsPromise);
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex++) {
      const tool = tools[toolIndex];
      if (tool !== undefined && remoteCandidateSet.has(tool.name)) {
        remoteAvailableNames.add(tool.name);
      }
    }
  }
  return filter(
    names,
    (name) =>
      !isUnavailable(name) || hasOwn(localTools, name) ||
      isFrameworkKnowledgeTool(name) || remoteAvailableNames.has(name),
  );
}

function selectAllowedHostTools(
  tools: HostToolSet,
  allowedNames: readonly string[],
  deniedToolNames: readonly string[],
): HostToolSet {
  const allowed = createPrivateSet(allowedNames);
  const entries = apply(objectEntries, Object, [tools]) as Array<
    [string, HostToolSet[string]]
  >;
  const selected: HostToolSet = {};
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined || !allowed.has(entry[0])) continue;
    defineOwnDataProperty(
      selected,
      entry[0],
      entry[1],
      { enumerable: true, configurable: true, writable: true },
    );
  }
  return retainTrustedSkillLoaderAliases({
    tools: selected,
    originalTools: tools,
    deniedToolNames,
  });
}

type CreationOptions = HostedChatRuntimeCreationOptions<
  RuntimeAgentMarkdownDefinition,
  RuntimeAgentThinkingConfig
>;
export type ExecutorRuntimePreparationGrant = Omit<ExecutorRuntimeGrantData, "models"> & {
  /** Preparation selections only. Invocation-wide call accounting is enforced by the broker. */
  models: ReadonlyMap<string, { maxOutputTokens: number; providerToolNames: readonly string[] }>;
};
export interface ExecutorRuntimeFacades {
  /** Must be the invocation's granted model proxy; missing models throw instead of using provider defaults. */
  resolveModelRuntime: AgentModelRuntimeResolver;
  /**
   * Optional and non-reserving: load the served model catalog that this
   * executor's model fact reads resolve to. Awaited once, after every grant
   * check and before thinking defaults are read, so the first run in a process
   * reads served facts. It must not resolve a model or reserve any resource,
   * and a failure is ignored: the reads then use protocol defaults. It may resolve to the non-secret key naming the loaded catalog;
   * preparation and the run then read under that key.
   */
  loadModelCatalog?: (signal: AbortSignal) => Promise<string | undefined | void>;
  hostTools: ReadonlyMap<string, HostToolSet>;
  remoteToolSources: ReadonlyMap<string, RemoteToolSource>;
  projectSteering?: {
    prepare(
      input: {
        definition: RuntimeAgentMarkdownDefinition;
        projectId: string | null;
        branchId?: string | null;
        signal: AbortSignal;
      },
    ): Promise<HostedChatRuntimeProjectSteering<RuntimeAgentMarkdownDefinition>>;
    refresh(
      signal: AbortSignal,
      availableToolNames?: readonly string[],
    ): Promise<AgentSystem> | AgentSystem;
  };
  latestConversationUserText?: (signal: AbortSignal) => Promise<string | null>;
  publishParentRunEvents?: NonNullable<CreationOptions["publishParentRunEvents"]>;
  toolExposureCheckpoint?: {
    initial?: CreationOptions["serverResolvedToolExposureCheckpoint"];
    persist: NonNullable<CreationOptions["persistToolExposureCheckpoint"]>;
  };
  providerReplayCheckpoint?: {
    initial?: CreationOptions["serverResolvedProviderReplayCheckpoints"];
    persist: NonNullable<CreationOptions["persistProviderReplayCheckpoint"]>;
  };
  /** API caller tools admitted by the trusted host, not project metadata. */
  callerToolNames?: readonly string[];
  /** Broker-owned hosted project credentials for framework knowledge retrieval. */
  hostedKnowledgeContext?: HostedKnowledgeExecutionContext;
  /** Own partial facade setup and prepared runtime resources, not the channel/allocation. */
  cleanup(): Promise<void>;
}
export interface RuntimePreparationSourceSnapshot {
  description: unknown;
  localTools: HostToolSet;
  toolAliases?: ReadonlyMap<string, string>;
  sourceIntegrationPolicy: PreparedHostedRuntimeAgentOptions["sourceIntegrationPolicy"];
}
/** Framework-owned source/lifetime adapter, never received from the execution protocol. */
export interface RuntimePreparationSource {
  readonly signal: AbortSignal;
  prepare(
    agentId: string,
    context: ExecutorOperationContext,
  ): Promise<RuntimePreparationSourceSnapshot>;
  instantiate: typeof createPreparedHostedRuntimeAgent;
  retainTask(task: Promise<unknown>): void;
  close(): Promise<void>;
}
export interface RuntimePreparationCoreOptions {
  binding: ExecutorBinding;
  source: ExecutorDiscoverySource;
  project: RuntimePreparationSource;
  grant?: ExecutorRuntimePreparationGrant;
  facades: ExecutorRuntimeFacades;
  projectTools?: RemoteToolSource;
}

function refuse(code: ConstructorParameters<typeof ExecutorRuntimePreparationError>[0]): never {
  throw new ExecutorRuntimePreparationError(code);
}
function snapshotGrant(
  grant: ExecutorRuntimePreparationGrant | undefined,
): ExecutorRuntimeGrantData | undefined {
  if (!grant) return undefined;
  if (!(grant.models instanceof Map)) return refuse("EXECUTOR_RUNTIME_INVALID_INPUT");
  const parsed = parseRuntimePreparationData(getExecutorRuntimeGrantDataSchema(), {
    ...grant,
    models: [...grant.models].map(([id, policy]) => ({ id, ...policy })),
  });
  if (
    parsed.models.some((model) =>
      !model.id.startsWith(VERYFRONT_CLOUD_MODEL_PREFIX) ||
      model.id.length === VERYFRONT_CLOUD_MODEL_PREFIX.length
    ) || !parsed.models.some((model) => model.id === parsed.defaultModelId) ||
    createPrivateSet(parsed.models.map((model) => model.id)).size !== parsed.models.length
  ) refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
  objectSetPrototypeOf(parsed, null);
  objectSetPrototypeOf(parsed.execution, null);
  return parsed;
}

function snapshotCheckpointFacade<I, C>(
  facade: { initial?: I; persist: (checkpoint: C) => void | Promise<void> } | undefined,
): { initial?: I; persist: (checkpoint: C) => void | Promise<void> } | undefined {
  if (!facade) return undefined;
  const descriptor = objectGetOwnPropertyDescriptor(facade, "initial");
  const initial = descriptor && hasOwn(descriptor, "value") ? descriptor.value as I : undefined;
  const persist = snapshotFacadeMethod(facade, "persist");
  const snapshot = {
    initial,
    persist: typeof persist === "function"
      ? (checkpoint: C) =>
        chain(
          resolvePrivatePromise(),
          () => apply(persist, facade, [checkpoint]) as void | Promise<void>,
        )
      : persist,
  };
  objectSetPrototypeOf(snapshot, null);
  return snapshot;
}

function snapshotFacadeMethod<T extends object, K extends keyof T>(facade: T, key: K): T[K] {
  let current: object | null = facade;
  for (let depth = 0; current !== null && current !== objectPrototype && depth < 128; depth++) {
    const descriptor = objectGetOwnPropertyDescriptor(current, key);
    if (descriptor) {
      const method = hasOwn(descriptor, "value") ? descriptor.value : undefined;
      return (typeof method === "function"
        ? (...args: unknown[]) => apply(method, facade, args)
        : undefined) as T[K];
    }
    current = objectGetPrototypeOf(current);
  }
  return undefined as T[K];
}

function snapshotSteeringFacade(
  facade: ExecutorRuntimeFacades["projectSteering"],
): ExecutorRuntimeFacades["projectSteering"] {
  if (!facade) return undefined;
  const snapshot = {
    prepare: snapshotFacadeMethod(facade, "prepare"),
    refresh: snapshotFacadeMethod(facade, "refresh"),
  };
  objectSetPrototypeOf(snapshot, null);
  return snapshot;
}
function sameBinding(left: ExecutorBinding, right: ExecutorBinding) {
  return left.allocationId === right.allocationId && left.generation === right.generation &&
    left.invocationId === right.invocationId;
}
function intersectNames(
  granted: readonly string[],
  source: true | readonly string[] | undefined,
  requested: readonly string[] | undefined,
  denied: readonly string[] = [],
) {
  return filter(
    granted,
    (name) =>
      (source === undefined || source === true || includes(source, name)) &&
      (requested === undefined || includes(requested, name)) && !includes(denied, name),
  );
}

/** Thinking defaults and the output allowance left after the reasoning reservation. */
function resolvePreparedOutput(
  request: ExecutorRuntimePrepareRequest,
  definition: RuntimeAgentMarkdownDefinition,
  modelId: string,
  grantedOutputTokens: number,
) {
  const thinking = request.thinking ?? definition.thinking ??
    resolveVeryfrontCloudModelThinking(modelId);
  let availableOutputTokens = grantedOutputTokens;
  // The served surface decides the protocol, so a newly served provider on
  // the Anthropic surface reserves its reasoning tokens like `anthropic/*`.
  if (isVeryfrontCloudAnthropicSurfaceModel(modelId)) {
    try {
      const effectiveThinking = thinking ?? resolveVeryfrontCloudModelThinking(modelId);
      const model = { id: modelId, modelId, provider: "anthropic" };
      const options = {
        reasoning: resolveVeryfrontCloudReasoningOption(modelId, effectiveThinking),
        providerOptions: resolveVeryfrontCloudThinkingProviderOptions(
          modelId,
          effectiveThinking,
        ),
      };
      objectSetPrototypeOf(model, null);
      objectSetPrototypeOf(options, null);
      availableOutputTokens -= getExecutorModelAdditiveReasoningTokens({ model, options });
    } catch {
      refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
    }
  }
  const maxOutputTokens = request.maxOutputTokens ?? availableOutputTokens;
  if (
    !numberIsSafeInteger(maxOutputTokens) || maxOutputTokens <= 0 ||
    maxOutputTokens > availableOutputTokens
  ) {
    refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
  }
  return { thinking, maxOutputTokens };
}

function requireConfiguredServerFacades(
  definition: RuntimeAgentMarkdownDefinition,
  effective: ExecutorRuntimeGrantData,
) {
  const configuredServers = definition.mcpServers ?? [];
  for (let index = 0; index < configuredServers.length; index++) {
    const server = configuredServers[index];
    if (server === undefined) continue;
    if (server.kind === "veryfront-studio" && server.required === false) continue;
    if (!includes(effective.remoteToolSourceIds, server.id ?? server.kind)) {
      if (server.kind === "veryfront-studio" && server.required === false) continue;
      refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    }
  }
}

function assertPreparationGrant(
  grant: ExecutorRuntimeGrantData | undefined,
  request: ExecutorRuntimePrepareRequest,
  binding: Parameters<typeof sameBinding>[0],
  context: ExecutorOperationContext,
): asserts grant is ExecutorRuntimeGrantData {
  if (!grant || grant.agentId !== request.agentId || !sameBinding(binding, context.binding)) {
    refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
  }
}

/**
 * One allocation's fixed-project preparation/stream dispatcher. Metadata never
 * installs execution authority; project navigation requires separate broker support.
 */
export function createRuntimePreparationCore(input: RuntimePreparationCoreOptions) {
  const grant = snapshotGrant(input.grant);
  const modelGrants = new Map(grant?.models.map((model) => [model.id, model]) ?? []);
  const binding = parseRuntimePreparationData(getExecutorBindingSchema(), input.binding);
  const source = parseRuntimePreparationData(getExecutorDiscoverySourceSchema(), input.source);
  objectSetPrototypeOf(binding, null);
  objectSetPrototypeOf(source, null);
  const installedModelResolver = input.facades.resolveModelRuntime;
  const facades: ExecutorRuntimeFacades = {
    resolveModelRuntime: snapshotFacadeMethod(input.facades, "resolveModelRuntime"),
    loadModelCatalog: snapshotFacadeMethod(input.facades, "loadModelCatalog"),
    cleanup: snapshotFacadeMethod(input.facades, "cleanup"),
    projectSteering: snapshotSteeringFacade(input.facades.projectSteering),
    latestConversationUserText: snapshotFacadeMethod(input.facades, "latestConversationUserText"),
    publishParentRunEvents: snapshotFacadeMethod(input.facades, "publishParentRunEvents"),
    hostTools: new Map(input.facades.hostTools),
    remoteToolSources: new Map(input.facades.remoteToolSources),
    toolExposureCheckpoint: snapshotCheckpointFacade(input.facades.toolExposureCheckpoint),
    providerReplayCheckpoint: snapshotCheckpointFacade(input.facades.providerReplayCheckpoint),
    hostedKnowledgeContext: input.facades.hostedKnowledgeContext,
    callerToolNames: Object.freeze([...(input.facades.callerToolNames ?? [])]),
  };
  if (input.projectTools) {
    facades.remoteToolSources = new Map(facades.remoteToolSources).set(
      input.projectTools.id,
      input.projectTools,
    );
  }
  objectSetPrototypeOf(facades, null);
  const lifetime = new AbortController();
  let preparation: Promise<JsonValue> | undefined;
  let preparedOperations: ReadonlyMap<string, ExecutorOperation> | undefined;
  let closing: Promise<void> | undefined;
  let resourcesStarted = false;
  let cleanup: Promise<void> | undefined;
  let startup: Promise<ReadableStream<Uint8Array>> | undefined;
  let producerCompletion: Promise<void> | undefined;
  let streamSignal = lifetime.signal;
  const settled = createPrivateDeferred<void>();
  void chain(settled.promise, () => {}, () => {});
  const assertActive = () => {
    if (lifetime.signal.aborted || input.project.signal.aborted) {
      refuse("EXECUTOR_RUNTIME_CLOSED");
    }
  };
  const release = () => {
    cleanup ??= chain(resolvePrivatePromise(), async () => {
      // Startup can still reserve producer work. Join both before releasing
      // facades, without joining the stream handler that calls this cleanup.
      if (startup !== undefined) await chain(startup, () => {}, () => {});
      if (producerCompletion !== undefined) await observePrivatePromise(producerCompletion);
      if (resourcesStarted) await observePrivatePromise(facades.cleanup());
    });
    return cleanup;
  };
  function close(): Promise<void> {
    if (closing !== undefined) return closing;
    closing = chain(resolvePrivatePromise(), async () => {
      if (preparation !== undefined) await chain(preparation, () => {}, () => {});
      let failed = false;
      try {
        await release();
      } catch {
        failed = true;
      }
      try {
        await observePrivatePromise(input.project.close());
      } catch {
        failed = true;
      }
      preparedOperations = undefined;
      if (failed) refuse("EXECUTOR_RUNTIME_CLEANUP_FAILED");
    });
    void chain(closing, settled.resolve, settled.reject);
    apply(abortController, lifetime, []);
    apply(removeEventListener, input.project.signal, ["abort", onDiscoveryAbort]);
    return closing;
  }
  const onDiscoveryAbort = () => {
    void chain(close(), () => {}, () => {});
  };
  apply(addEventListener, input.project.signal, ["abort", onDiscoveryAbort, { once: true }]);
  if (input.project.signal.aborted) onDiscoveryAbort();

  function requireGrantedSourceFacades(effective: ExecutorRuntimeGrantData) {
    for (let index = 0; index < effective.hostToolFacadeIds.length; index++) {
      const id = effective.hostToolFacadeIds[index];
      if (id === undefined) continue;
      if (!privateMapHas(facades.hostTools, id)) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    }
    for (let index = 0; index < effective.remoteToolSourceIds.length; index++) {
      const id = effective.remoteToolSourceIds[index];
      if (id === undefined) continue;
      if (!privateMapHas(facades.remoteToolSources, id)) {
        refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
      }
    }
  }

  function requireFacades(
    definition: RuntimeAgentMarkdownDefinition,
    effective: ExecutorRuntimeGrantData,
    requestedToolNames?: readonly string[],
  ) {
    if (
      typeof facades.resolveModelRuntime !== "function" || typeof facades.cleanup !== "function"
    ) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    requireGrantedSourceFacades(effective);
    if (
      !isHostedToolSelectionClosed(definition.tools, requestedToolNames, definition.deniedTools)
    ) {
      requireConfiguredServerFacades(definition, effective);
    }
    if (
      (effective.execution.projectId !== null ||
        includes(effective.requiredCapabilities ?? [], "project-steering")) &&
      (typeof facades.projectSteering?.prepare !== "function" ||
        typeof facades.projectSteering?.refresh !== "function")
    ) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    if (
      includes(effective.requiredCapabilities ?? [], "conversation-user-text") &&
      typeof facades.latestConversationUserText !== "function"
    ) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    if (effective.execution.kind === "canonical") {
      if (
        typeof facades.publishParentRunEvents !== "function" ||
        typeof facades.toolExposureCheckpoint?.persist !== "function"
      ) {
        refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
      }
      if (
        effective.execution.providerReplay === "required" &&
        typeof facades.providerReplayCheckpoint?.persist !== "function"
      ) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
    }
  }

  async function prepare(
    request: ExecutorRuntimePrepareRequest,
    context: ExecutorOperationContext,
  ): Promise<JsonValue> {
    try {
      assertActive();
      assertPreparationGrant(grant, request, binding, context);
      const preparedSource = await observePrivatePromise(
        input.project.prepare(request.agentId, context),
      );
      const resolveDefinition = () => {
        const described = parseDiscoveryData(
          getExecutorAgentDescribeResultSchema(),
          preparedSource.description,
          true,
        );
        if (
          !described.ok || described.value.definition.id !== grant!.agentId ||
          verifyHostedRuntimeSourceBinding(source, described.value.source)
        ) {
          refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
        }
        return described.value.definition;
      };
      // The closed selector strips startup, knowledge, MCP and tool-result fields.
      const definition = applyClosedRuntimeToolSelector(resolveDefinition());
      const modelId = request.modelId ?? grant.defaultModelId;
      const resolveModelGrant = () => {
        const modelGrant = privateMapGet(modelGrants, modelId);
        if (
          !modelGrant || (request.maxSteps !== undefined && request.maxSteps > grant!.maxSteps) ||
          (request.maxOutputTokens !== undefined &&
            request.maxOutputTokens > modelGrant.maxOutputTokens)
        ) refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
        return modelGrant;
      };
      const modelGrant = resolveModelGrant();
      let catalogScopeKey: string | undefined;
      if (facades.loadModelCatalog) {
        try {
          const key = await observePrivatePromise(facades.loadModelCatalog(context.signal));
          if (typeof key === "string" && key) catalogScopeKey = key;
        } catch {
          // The reads below use protocol defaults.
        }
        assertActive();
      }
      // Preparation and every later read of the run use the same catalog, so a
      // call carries exactly the thinking controls its preparation reserved for.
      const catalogContext = catalogScopeKey === undefined ? undefined : { catalogScopeKey };
      const withServedFacts = <T>(read: () => T): T =>
        catalogContext ? runWithVeryfrontCloudContext(catalogContext, read) : read();
      const { thinking, maxOutputTokens } = withServedFacts(() =>
        resolvePreparedOutput(request, definition, modelId, modelGrant.maxOutputTokens)
      );
      requireFacades(definition, grant, request.allowedToolNames);
      // Enroll only after agent.describe returns: a failed discovery operation
      // can await discovery.close(). No remaining preparation work awaits it.
      input.project.retainTask(preparation!);
      const assembleLocalTools = (): HostToolSet => {
        let localTools: HostToolSet = preparedSource.localTools;
        for (let index = 0; index < grant!.hostToolFacadeIds.length; index++) {
          const id = grant!.hostToolFacadeIds[index];
          if (id === undefined) continue;
          // Object spread creates own data properties without invoking mutable
          // Object.assign or inherited setters with private facade values.
          localTools = { ...localTools, ...privateMapGet(facades.hostTools, id) };
        }
        return localTools;
      };
      const localTools = assembleLocalTools();
      // Grants, authored selectors, request selectors and denials all pass
      // through here, so both names of a renamed platform tool compare as its
      // current name. Only a name in the reserved platform namespace is read
      // this way: a bare name may be a project tool or a tool of another
      // server and stays exactly as written. A local tool that owns the stored
      // name keeps it, and a trusted host binding under the other name of the
      // pair is the tool served, so the name resolves to the one it carries.
      const ownsLocalTool = (name: string) => hasOwn(localTools, name);
      const hasTrustedLocalBinding = (name: string) =>
        hasOwn(localTools, name) && hasTrustedHostToolProvenance(localTools[name]);
      const normalizeGrantedToolNames = (names: readonly string[]) => [
        ...createPrivateSet(mapPrivateArray(
          [
            ...resolveOwnerScopedToolNames({
              toolNames: names,
              agentId: definition.id,
              localTools,
            })!,
          ],
          (name) => resolveRenamedPlatformSelector(name, ownsLocalTool, hasTrustedLocalBinding),
        )),
      ];
      // Project metadata may resolve selectors, never rewrite trusted authority.
      const normalizeToolNames = (names: readonly string[]) =>
        normalizeGrantedToolNames(
          preparedSource.toolAliases
            ? mapPrivateArray(names, (name) => preparedSource.toolAliases!.get(name) ?? name)
            : names,
        );
      const deniedToolSet = createPrivateSet(definition.deniedTools ?? []);
      const normalizedDenials = normalizeToolNames(definition.deniedTools ?? []);
      const appendNormalizedDenials = () => {
        for (let index = 0; index < normalizedDenials.length; index++) {
          const name = normalizedDenials[index];
          if (name !== undefined) deniedToolSet.add(name);
        }
        // A denial of either name of a renamed platform tool, in either
        // spelling, denies the platform tool under both reserved names. No
        // bare name is added, so a project tool is denied only as written.
        const written = [...deniedToolSet];
        for (let index = 0; index < written.length; index++) {
          const reserved = reservedRenamedPlatformToolNames(written[index]!);
          for (let nameIndex = 0; nameIndex < reserved.length; nameIndex++) {
            deniedToolSet.add(reserved[nameIndex]!);
          }
        }
      };
      appendNormalizedDenials();
      const deniedToolNames = [...deniedToolSet];
      const remoteToolSources: RemoteToolSource[] = [];
      const remoteToolCatalogs = new Map<RemoteToolSource, Promise<readonly ToolDefinition[]>>();
      const populateRemoteToolSources = () => {
        for (let index = 0; index < grant!.remoteToolSourceIds.length; index++) {
          const id = grant!.remoteToolSourceIds[index];
          if (id === undefined) continue;
          let remoteToolSource = privateMapGet(facades.remoteToolSources, id)!;
          const isPlatformSource = hasTrustedPlatformSource(remoteToolSource);
          if (isPlatformSource) {
            remoteToolSource = createLivePlatformMcpSource(remoteToolSource);
          }
          const servers = filter(
            definition.mcpServers ?? [],
            (server) => (server.id ?? server.kind) === id,
          );
          for (let serverIndex = 0; serverIndex < servers.length; serverIndex++) {
            const server = servers[serverIndex];
            if (server !== undefined) {
              remoteToolSource = wrapRemoteToolSourceWithMcpPolicy(
                remoteToolSource,
                isPlatformSource
                  ? withPlatformMcpPolicyAliases(server.toolPolicy)
                  : server.toolPolicy,
              );
            }
          }
          defineOwnDataProperty(
            remoteToolSources,
            remoteToolSources.length,
            remoteToolSource,
            { enumerable: true, configurable: true, writable: true },
          );
        }
      };
      // A closed selector calls no tools, so no remote source is connected or listed.
      if (
        !isHostedToolSelectionClosed(
          definition.tools,
          request.allowedToolNames,
          definition.deniedTools,
        )
      ) {
        populateRemoteToolSources();
      }
      if (remoteToolSources.length > 0) resourcesStarted = true;
      const resolveInitialToolSelection = () => {
        const authoredToolNames = resolveHostedRuntimeAllowedTools({
          configuredTools: definition.tools,
          configuredDeniedTools: definition.deniedTools,
          configuredDelegates: definition.delegates,
          configuredSkills: definition.skills,
          configuredKnowledge: definition.knowledge,
          requestedTools: undefined,
        });
        const sourceToolNames = authoredToolNames === undefined ||
            isHostedToolSelectionClosed(definition.tools, undefined, definition.deniedTools)
          ? authoredToolNames
          : [...createPrivateSet([...authoredToolNames, ...(facades.callerToolNames ?? [])])];
        const allowedToolNames = intersectNames(
          normalizeGrantedToolNames(grant!.allowedToolNames),
          arrayIsArray(sourceToolNames) ? normalizeToolNames(sourceToolNames) : sourceToolNames,
          request.allowedToolNames === undefined
            ? undefined
            : normalizeToolNames(request.allowedToolNames),
          deniedToolNames,
        );
        return { sourceToolNames, allowedToolNames };
      };
      const { sourceToolNames, allowedToolNames: initialAllowedToolNames } =
        resolveInitialToolSelection();
      let allowedToolNames = initialAllowedToolNames;
      allowedToolNames = await pruneUnavailableOptionalStudioToolNames(
        allowedToolNames,
        definition,
        grant,
        localTools,
        remoteToolSources,
        remoteToolCatalogs,
        context.signal,
      );
      if (
        includes(allowedToolNames, "studio_open_project") ||
        includes(allowedToolNames, "veryfront__studio_open_project")
      ) {
        refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
      }
      const providerToolNames = intersectNames(
        modelGrant.providerToolNames,
        resolveHostedRuntimeAllowedProviderTools({
          configuredProviderTools: definition.providerTools,
          requestedTools: undefined,
        }),
        request.providerToolNames,
        definition.deniedTools,
      );
      const resolveModelRuntime: AgentModelRuntimeResolver = (id) => {
        assertActive();
        if (!privateMapHas(modelGrants, id)) refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
        return facades.resolveModelRuntime(id) ?? refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
      };
      registerModelRuntimeResolverRevoker(
        resolveModelRuntime,
        () => revokeModelRuntimeResolver(installedModelResolver),
      );
      // The first facade call can reserve resources before throwing.
      resourcesStarted = true;
      resolveModelRuntime(modelId);
      const execution = grant.execution;
      const steeringResult = facades.projectSteering
        ? await observePrivatePromise(facades.projectSteering.prepare({
          definition,
          projectId: execution.projectId,
          branchId: execution.branchId,
          signal: context.signal,
        }))
        : undefined;
      const resolveSteering = () => {
        const steering = steeringResult === undefined ? undefined : parseRuntimePreparationData(
          getExecutorRuntimeSteeringSchema(),
          steeringResult,
        );
        assertActive();
        if (steering && steering.agent.id !== definition.id) {
          refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
        }
        return steering;
      };
      const steering = resolveSteering();
      const selectRuntimeSkills = () => {
        return resolveRuntimeSkillSelectorForAgent({
          skills: steering?.initialSkills ?? [],
          agentId: definition.id,
          selector: definition.skills === false ? [] : definition.skills,
        });
      };
      const skills = selectRuntimeSkills();
      const availableSkillIds = skills.allowedSkillIds;
      const hasKnownEmptySkillManifest = availableSkillIds?.length === 0;
      if (
        sourceToolNames !== undefined || request.allowedToolNames === undefined ||
        hasKnownEmptySkillManifest
      ) {
        const applySkillToolSelection = () => {
          const grantedLocalToolNames = filter(
            normalizeGrantedToolNames(grant!.allowedToolNames),
            (name) => hasOwn(localTools, name),
          );
          const trustedGrantedLocalToolNames = filter(
            grantedLocalToolNames,
            (name) => hasTrustedHostToolProvenance(localTools[name]),
          );
          const effectiveSourceTools = resolveHostedRuntimeAllowedToolNames({
            allowedToolNames: normalizeToolNames(sourceToolNames ?? allowedToolNames),
            localToolNames: grantedLocalToolNames,
            trustedLocalToolNames: trustedGrantedLocalToolNames,
            availableSkillIds,
            configDerivedSelector: request.allowedToolNames === undefined &&
              !(definition.tools === true && (definition.deniedTools?.length ?? 0) > 0),
          });
          const assertEmptySkillSelection = () => {
            if (
              hasKnownEmptySkillManifest && request.allowedToolNames !== undefined &&
              effectiveSourceTools !== null
            ) {
              const requestedToolNames = normalizeToolNames(request.allowedToolNames);
              forEachPrivateArray(requestedToolNames, (name) => {
                if (
                  name !== undefined && includes(EMPTY_SKILL_MANIFEST_TOOL_NAMES, name) &&
                  includes(trustedGrantedLocalToolNames, name) && !effectiveSourceTools.has(name)
                ) refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
              });
            }
          };
          assertEmptySkillSelection();
          allowedToolNames = intersectNames(
            normalizeGrantedToolNames(grant!.allowedToolNames),
            effectiveSourceTools === null ? undefined : [...effectiveSourceTools],
            request.allowedToolNames === undefined
              ? undefined
              : normalizeToolNames(request.allowedToolNames),
            deniedToolNames,
          );
        };
        applySkillToolSelection();
        allowedToolNames = await pruneUnavailableOptionalStudioToolNames(
          allowedToolNames,
          definition,
          grant,
          localTools,
          remoteToolSources,
          remoteToolCatalogs,
          context.signal,
        );
      }
      const createTaskContext = () => {
        return {
          ...execution,
          steeringRevision: 0,
          agentId: definition.id,
          model: modelId,
          availableSkillIds,
          ...(execution.kind === "canonical"
            ? { parentRunId: execution.runId, parentMessageId: execution.messageId }
            : {}),
        };
      };
      const taskContext = createTaskContext();
      objectSetPrototypeOf(taskContext, null);
      const resolveInstructions = () =>
        request.instructions ??
          (steering
            ? buildInteractiveVeryfrontCloudRuntimeInstructions({
              agentConfig: definition,
              projectId: execution.projectId,
              branchId: execution.branchId,
              instructions: steering.initialProjectInstructions ?? "",
              skills: includes(allowedToolNames, "load_skill") ||
                  includes(allowedToolNames, "veryfront__load_skill")
                ? skills.definitions
                : [],
              environmentContext: steering.environmentContext,
              availableToolNames: allowedToolNames,
              skillLoaderToolName: resolveHostedRuntimeSkillLoaderToolName(allowedToolNames),
            })
            : renderVeryfrontDocsOrigin(definition.system ?? definition.instructions));
      const security = withCallerStreamMasking(
        definition.security,
        request.filterStreamedPII === true ? { output: { filterStreamedPII: true } } : undefined,
      );
      const definitionToolOptions = () => ({
        ...(definition.maxStepOutputTokens === undefined
          ? {}
          : { maxStepOutputTokens: definition.maxStepOutputTokens }),
        ...(definition.toolLoading !== undefined ? { toolLoading: definition.toolLoading } : {}),
        ...(definition.bootstrapTools !== undefined
          ? { bootstrapTools: definition.bootstrapTools }
          : {}),
        ...(definition.optionalBootstrapTools !== undefined
          ? { optionalBootstrapTools: definition.optionalBootstrapTools }
          : {}),
        ...(definition.bootstrapSkill !== undefined
          ? { bootstrapSkill: definition.bootstrapSkill }
          : {}),
        ...(definition.toolResultContext !== undefined
          ? { toolResultContext: definition.toolResultContext }
          : {}),
        ...(definition.knowledge !== undefined ? { knowledge: definition.knowledge } : {}),
        ...(definition.knowledgeSearchFirst !== undefined
          ? { knowledgeSearchFirst: definition.knowledgeSearchFirst }
          : {}),
        ...(security === undefined ? {} : { security }),
        ...(definition.toolApproval !== undefined
          ? { toolApproval: definition.toolApproval as AgentConfig["toolApproval"] }
          : {}),
      });
      const canonicalPersistenceOptions = () => ({
        ...(execution.kind === "canonical"
          ? {
            parentRunId: execution.runId,
            parentMessageId: execution.messageId,
            publishParentRunEvents: facades.publishParentRunEvents,
            persistToolExposureCheckpoint: facades.toolExposureCheckpoint!.persist,
            serverResolvedToolExposureCheckpoint: facades.toolExposureCheckpoint!.initial,
            requireToolExposureCheckpointPersistence: true as const,
            ...(execution.providerReplay === "required"
              ? {
                persistProviderReplayCheckpoint: facades.providerReplayCheckpoint!.persist,
                serverResolvedProviderReplayCheckpoints: facades.providerReplayCheckpoint!.initial,
                providerReplayCheckpointMessageId: execution.messageId,
                requireProviderReplayCheckpointPersistence: true as const,
              }
              : {}),
          }
          : {}),
      });
      const buildPreparedOptions = (): PreparedHostedRuntimeAgentOptions["options"] => {
        return {
          ...execution,
          agentId: definition.id,
          model: modelId,
          instructions: resolveInstructions(),
          temperature: request.temperature ?? definition.temperature,
          ...(definition.parallelToolCalls === undefined
            ? {}
            : { parallelToolCalls: definition.parallelToolCalls }),
          thinking,
          maxSteps: mathMin(
            request.maxSteps ?? grant!.maxSteps,
            definition.maxSteps ?? grant!.maxSteps,
            grant!.maxSteps,
          ),
          maxOutputTokens,
          maxOutputTokensExplicit: request.maxOutputTokens !== undefined,
          allowedTools: allowedToolNames,
          allowedProviderTools: providerToolNames,
          availableSkillIds,
          ...definitionToolOptions(),
          skillSelectorPolicy: skills.policy,
          skillSourcePaths: skills.skillSourcePaths,
          ...(request.serverResolvedResumeToolCall
            ? { serverResolvedResumeToolCall: request.serverResolvedResumeToolCall }
            : {}),
          ...(steering
            ? {
              liveProjectSteering: {
                ...steering,
                agent: definition,
                initialSkills: skills.definitions,
              },
            }
            : {}),
          ...canonicalPersistenceOptions(),
        };
      };
      const options = buildPreparedOptions();
      objectSetPrototypeOf(options, null);
      const collectFacadeAllowedToolNames = () => {
        const facadeAllowedToolSet = createPrivateSet<string>();
        for (let index = 0; index < allowedToolNames.length; index++) {
          const name = allowedToolNames[index];
          if (name !== undefined) facadeAllowedToolSet.add(name);
        }
        for (let index = 0; index < providerToolNames.length; index++) {
          const name = providerToolNames[index];
          if (name !== undefined) facadeAllowedToolSet.add(name);
        }
        return [...facadeAllowedToolSet];
      };
      const facadeAllowedToolNames = collectFacadeAllowedToolNames();
      const assemblyInput: Parameters<typeof prepareFacadedHostedChatRuntimeToolAssembly>[0] = {
        signal: context.signal,
        taskContext,
        instructions: options.instructions,
        localTools: selectAllowedHostTools(localTools, facadeAllowedToolNames, deniedToolNames),
        sourceIntegrationPolicy: preparedSource.sourceIntegrationPolicy,
        hostToolPolicy: { allow: facadeAllowedToolNames },
        allowedToolNames,
        deniedToolNames,
        allowedProviderToolNames: providerToolNames,
        ...(definition.tools === false ? { closedToolSelector: true } : {}),
        toolLoading: definition.toolLoading,
        bootstrapTools: definition.bootstrapTools,
        optionalBootstrapTools: definition.optionalBootstrapTools,
        knowledge: definition.knowledge,
        hostedKnowledgeContext: facades.hostedKnowledgeContext,
        // Executor models run through Veryfront Cloud whatever their id form.
        providerNativeToolNames: withServedFacts(() =>
          getProviderNativeToolNames({ model: modelId, hosted: true })
        ),
        // Granted IDs are always `veryfront-cloud/...`, so the target keeps
        // that route; the broker-loaded catalog names its wire surface. The
        // executor's model proxy carries no cloud facts, so the runtime
        // converts tools for this target too.
        toolSchemaTarget: withServedFacts(() => resolveProviderToolSchemaTarget(modelId)),
        reservedToolSlots: getToolResultReaderReservedToolSlots(definition.toolResultContext),
        sourceProviderToolNames: definition.providerTools,
        prepareRemoteToolInput: ({ toolName, toolInput }) =>
          applyDefaultResearchArtifactPath(toolName, toolInput, taskContext),
        shouldRetryWithRemoteTool: ({ toolName, toolInput, error }) =>
          shouldRetryCreateResearchArtifactAsUpdate({
            toolName,
            toolInput,
            taskContext,
            error,
          }),
        remoteToolSources,
        onSteeringMutation: (mutation) => {
          if (mutation.instructionsChanged || mutation.skillsChanged) {
            incrementSteeringRevision(taskContext);
          }
        },
        loadLatestConversationUserText: facades.latestConversationUserText,
      };
      objectSetPrototypeOf(assemblyInput, null);
      // Assembly reads the served provider tools, so it uses the same catalog.
      const toolAssembly = await observePrivatePromise(
        catalogContext
          ? runWithVeryfrontCloudContextAsync(
            catalogContext,
            () => prepareFacadedHostedChatRuntimeToolAssembly(assemblyInput),
          )
          : prepareFacadedHostedChatRuntimeToolAssembly(assemblyInput),
      );
      assertActive();
      const assertToolAssemblyCoverage = () => {
        for (const name of toolAssembly.normalizedAllowedToolNames ?? []) {
          if (includes(toolAssembly.authorizedToolNames, name)) continue;
          const localToolDescriptor = objectGetOwnPropertyDescriptor(
            assemblyInput.localTools,
            name,
          );
          const localTool = localToolDescriptor && hasOwn(localToolDescriptor, "value")
            ? localToolDescriptor.value
            : undefined;
          const isBareTrustedHostTool = apply(stringIndexOf, name, ["__"]) === -1 &&
            hasTrustedHostToolProvenance(localTool);
          if (
            !isBareTrustedHostTool ||
            !includes(toolAssembly.authorizedToolNames, `veryfront__${name}`)
          ) {
            refuse("EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE");
          }
        }
      };
      assertToolAssemblyCoverage();
      const scopedAssembly = {
        ...toolAssembly,
        runtimeTools: scopeHostedRuntimeToolResults(toolAssembly.runtimeTools),
      };
      objectSetPrototypeOf(scopedAssembly, null);
      const createRuntimeInput = (): PreparedHostedRuntimeAgentOptions => {
        return {
          options,
          taskContext,
          toolAssembly: scopedAssembly,
          modelId,
          sourceIntegrationPolicy: preparedSource.sourceIntegrationPolicy,
          refreshSystem: facades.projectSteering
            ? () =>
              facades.projectSteering!.refresh(streamSignal, toolAssembly.modelVisibleToolNames)
            : undefined,
        };
      };
      const runtimeInput = createRuntimeInput();
      const runtimeOptions: NonNullable<Parameters<typeof createPreparedHostedRuntimeAgent>[1]> = {
        resolveModelRuntime,
        manualPause: getHostedAgentPauseCreationOptions(input.project),
        preserveToolCatalog: true,
        onStreamCompletion: (completion) => {
          producerCompletion = completion;
          input.project.retainTask(completion);
        },
      };
      objectSetPrototypeOf(runtimeInput, null);
      objectSetPrototypeOf(runtimeOptions, null);
      const runtimeAgent = withServedFacts(() =>
        input.project.instantiate(runtimeInput, runtimeOptions)
      );
      assertActive();
      const preparedRuntimeHandle = crypto.randomUUID();
      preparedOperations = createExecutorAgentOperations({
        preparedRuntimeHandle,
        startStream: (streamInput) => {
          streamSignal = streamInput.abortSignal;
          startup = chain(resolvePrivatePromise(), () => {
            assertActive();
            const streamOptions: Parameters<typeof createHostedChatRuntimeDataStream>[0] = {
              runtimeAgent,
              sourceIntegrationPolicy: preparedSource.sourceIntegrationPolicy,
              agentId: definition.id,
              projectId: execution.projectId ?? undefined,
              projectSlug: execution.projectSlug,
              ...(execution.kind === "canonical"
                ? { runId: execution.runId, conversationId: execution.conversationId }
                : {}),
              ...(options.maxOutputTokensExplicit === false
                ? {}
                : { maxOutputTokens: options.maxOutputTokens }),
              ...(catalogContext
                ? {
                  runStream: <T>(operation: () => Promise<T>) =>
                    runWithVeryfrontCloudContextAsync(catalogContext, operation),
                }
                : {}),
            };
            if (execution.kind === "canonical") {
              inheritHostedToolApprovalCapability(streamOptions, input.project);
              // An account chat has no current project: its tools bind with none, which matches only
              // a tool context that names none. The hosted runtime proves the run has no current
              // project from its credential; here the host-built, validated grant is that proof: the
              // installed agent service fills `projectId` from the verified run, never from the
              // request, and the managed executor broker (`snapshotTrustedRuntime`) refuses a grant
              // with no project unless its owner's scope is global.
              registerHostedToolRunAuthorization(streamOptions, {
                projectId: execution.projectId ?? undefined,
                runId: execution.runId,
              });
            }
            objectSetPrototypeOf(streamOptions, null);
            return createHostedChatRuntimeDataStream(streamOptions, streamInput);
          });
          input.project.retainTask(startup);
          return startup;
        },
        cleanup: release,
      });
      return executorAgentJson({
        ok: true,
        value: { preparedRuntimeHandle, runtimeKind: "framework", modelId },
      }, "EXECUTOR_AGENT_INPUT_TOO_LARGE");
    } catch (error) {
      try {
        await release();
      } catch {
        return { ok: false, code: "EXECUTOR_RUNTIME_CLEANUP_FAILED" };
      }
      const code = runtimePreparationFailureCode(error, lifetime.signal);
      return { ok: false, code };
    }
  }

  const operations = new Map<string, ExecutorOperation>();
  operations.set("runtime.prepare", {
    mode: "unary",
    async handle(value, context) {
      try {
        assertActive();
        if (preparation !== undefined) refuse("EXECUTOR_RUNTIME_ALREADY_PREPARED");
        const request = parseRuntimePreparationData(
          getExecutorRuntimePrepareRequestSchema(),
          value,
        );
        executorAgentJson(request, "EXECUTOR_AGENT_INPUT_TOO_LARGE");
        const cancel = () => {
          void chain(close(), () => {}, () => {});
        };
        apply(addEventListener, context.signal, ["abort", cancel, { once: true }]);
        preparation = prepare(request, {
          ...context,
          signal: combineSignals(context.signal, lifetime.signal),
        });
        if (context.signal.aborted) cancel();
        try {
          return await observePrivatePromise(preparation);
        } finally {
          apply(removeEventListener, context.signal, ["abort", cancel]);
        }
      } catch (error) {
        return {
          ok: false,
          code: error instanceof ExecutorRuntimePreparationError
            ? error.code
            : "EXECUTOR_RUNTIME_INVALID_INPUT",
        };
      }
    },
  });
  operations.set("agent.stream", {
    mode: "stream",
    async *handle(value, context) {
      assertActive();
      if (!sameBinding(binding, context.binding)) refuse("EXECUTOR_RUNTIME_NOT_GRANTED");
      const operation = preparedOperations === undefined
        ? undefined
        : privateMapGet(preparedOperations, "agent.stream");
      if (operation?.mode !== "stream") refuse("EXECUTOR_RUNTIME_NOT_PREPARED");
      yield* getPrivateAsyncIterator(operation.handle(value, {
        ...context,
        signal: combineSignals(context.signal, lifetime.signal),
      }));
    },
  });
  return { operations, close, settled: settled.promise, signal: lifetime.signal };
}
