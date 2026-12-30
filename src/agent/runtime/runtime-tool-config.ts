import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { readRegisteredMcpServer } from "#veryfront/tool/registered-mcp-server.ts";
import type { CreditLimit } from "#veryfront/chat/credit-limit.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import { appendPrivateArray } from "#veryfront/security/private-array.ts";
import type { ToolDefinition, ToolDiscoveryMetadata } from "#veryfront/tool/types.ts";
import { copyToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import type { AgentConfig } from "../types.ts";
import { defineSchema } from "#veryfront/schemas";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import type { RuntimeRemoteToolConfig } from "./mcp-server-tool-sources.ts";
import { resolveEffectiveSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { type SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import {
  isSupportedToolExposureCheckpointVersion,
  isValidToolExposureCheckpointName,
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposureCheckpoint,
} from "./tool-exposure.ts";
import { type ProviderReplayCheckpoint } from "./provider-replay.ts";
import type { ProviderToolSchemaTarget } from "./model-resolution.ts";

const ArrayIsArray = Array.isArray;
const NativeSet = Set;
const SetAdd = Set.prototype.add;
const SetHas = Set.prototype.has;
const reflectApply = Reflect.apply;

function snapshotStringArray(value: unknown): string[] | undefined {
  if (!ArrayIsArray(value)) return undefined;
  const snapshot: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = value[index];
    if (typeof entry !== "string") return undefined;
    snapshot[snapshot.length] = entry;
  }
  return snapshot;
}

/** Internal schema-loading mode derived from the authored tools selector. */
export type RuntimeToolLoadingMode = "eager" | "deferred" | "proxy";

export const SOURCE_INTEGRATION_POLICY_CONTEXT_KEY = "__vfSourceIntegrationPolicy";

/**
 * Sanitized cause handed to the replay turn failure hook.
 *
 * Only the already-sanitized `{message, code, limit}` triple that the runtime
 * sends on the stream crosses this boundary. The raw provider error never does,
 * and `limit` carries nothing but the public credit-limit kind.
 */
export type ProviderReplayTurnFailure = {
  message: string;
  code?: string;
  limit?: CreditLimit;
};

export const MAX_PROVIDER_REPLAY_INVOKE_AGENT_TOOL_CALLS = 100;
export const MAX_PROVIDER_REPLAY_TOOL_CALL_ID_LENGTH = 128;
export const MAX_PROVIDER_REPLAY_TOOL_ARGS_JSON_LENGTH = 512 * 1_024;

function hasUniqueProviderReplayToolCallIds(
  calls: readonly { toolCallId: string }[],
): boolean {
  const ids = new NativeSet<string>();
  for (let index = 0; index < calls.length; index++) {
    const toolCallId = calls[index]?.toolCallId;
    if (!toolCallId || reflectApply(SetHas, ids, [toolCallId]) as boolean) return false;
    reflectApply(SetAdd, ids, [toolCallId]);
  }
  return true;
}

/** Private all-of dispatch snapshot for one completed provider turn. */
export const getProviderReplayInvokeAgentToolCallsSchema = defineSchema((v) =>
  v.array(
    v.object({
      toolCallId: v.string().min(1).max(MAX_PROVIDER_REPLAY_TOOL_CALL_ID_LENGTH),
      toolName: v.union([
        v.literal("invoke_agent"),
        v.literal("veryfront__invoke_agent"),
      ]),
      toolArgsJson: v.string().min(1).max(MAX_PROVIDER_REPLAY_TOOL_ARGS_JSON_LENGTH),
    }),
  ).min(2).max(MAX_PROVIDER_REPLAY_INVOKE_AGENT_TOOL_CALLS).refine(
    hasUniqueProviderReplayToolCallIds,
    { message: "invoke_agent tool call ids must be unique within one provider turn" },
  )
);

export type ProviderReplayInvokeAgentToolCall = InferSchema<
  ReturnType<typeof getProviderReplayInvokeAgentToolCallsSchema>
>[number];
export type ProviderReplayInvokeAgentToolName = ProviderReplayInvokeAgentToolCall["toolName"];

export type RuntimeToolFilterConfig = AgentConfig & {
  __vfForwardedIntegrationToolDefs?: Array<
    {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      discovery?: ToolDiscoveryMetadata;
      registeredMcpServer?: ToolDefinition["registeredMcpServer"];
    }
  >;
  __vfToolExposureCheckpoint?: ToolExposureCheckpoint;
  __vfProviderReplayCheckpoints?: readonly ProviderReplayCheckpoint[];
  __vfProviderReplayCheckpointMessageId?: string;
  __vfProviderReplayInvokeAgentToolNames?: ProviderReplayInvokeAgentToolName[];
  __vfPersistProviderReplayCheckpoint?: (
    checkpoint: ProviderReplayCheckpoint,
  ) => void | Promise<void>;
  __vfProviderReplayCheckpointTurnComplete?: (
    invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[],
  ) => void | Promise<void>;
  __vfProviderReplayCheckpointTurnFailed?: (
    failure?: ProviderReplayTurnFailure,
  ) => void | Promise<void>;
  __vfProviderReplayCheckpointPersistenceRequired?: boolean;
  __vfPersistToolExposureCheckpoint?: (
    checkpoint: ToolExposureCheckpoint,
  ) => void | Promise<void>;
  __vfToolExposureCheckpointPersistenceRequired?: boolean;
  __vfToolLoadingMode?: RuntimeToolLoadingMode;
  __vfToolBootstrapNames?: readonly string[];
  /** Tool schema target trusted preparation resolved from the run's served catalog. */
  __vfToolSchemaTarget?: ProviderToolSchemaTarget;
  /** Authored startup tools a host already merged; provider capping must retain them. */
  __vfRetainedBootstrapToolNames?: readonly string[];
  __vfOperationalToolLoadingOverride?: "eager";
  __vfPreassembledSkillContext?: boolean;
  /**
   * Output allowance a trusted host grants when the caller requested none. It
   * caps the implicit default and stays implicit in the request budget.
   */
  __vfMaxOutputTokensCeiling?: number;
} & RuntimeRemoteToolConfig;

/** Effective runtime loading mode and the trusted source that selected it. */
export type RuntimeToolLoadingResolution = {
  mode: RuntimeToolLoadingMode;
  provenance:
    | "host-operational-override"
    | "host-runtime-binding"
    | "authored-tool-loading"
    | "tools-selector";
};

/**
 * Close a `tools: false` config in place, matching agent(): no skills,
 * knowledge, delegates, MCP servers, startup tools or skill, or tool-result
 * reader. Every one of those runs through or exposes a callable tool.
 */
export function closeAgentConfigToolSelector(config: RuntimeAgentConfig): void {
  config.skills = false;
  config.knowledge = undefined;
  config.delegates = undefined;
  config.mcpServers = undefined;
  config.bootstrapSkill = undefined;
  config.bootstrapTools = undefined;
  config.optionalBootstrapTools = undefined;
  config.toolResultContext = undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isToolSearchDenied(config: AgentConfig): boolean {
  if (config.tools === false) return true;
  const deniedTools = (config as { deniedTools?: unknown }).deniedTools;
  if (
    ArrayIsArray(deniedTools) &&
    (deniedTools.includes(TOOL_SEARCH_TOOL_NAME) || deniedTools.includes("tool_search"))
  ) {
    return true;
  }
  return isRecord(config.tools) &&
    (config.tools[TOOL_SEARCH_TOOL_NAME] === false || config.tools.tool_search === false);
}

function isToolCallDenied(config: AgentConfig): boolean {
  const deniedTools = (config as { deniedTools?: unknown }).deniedTools;
  return ArrayIsArray(deniedTools) &&
      (deniedTools.includes(TOOL_CALL_TOOL_NAME) || deniedTools.includes("tool_call")) ||
    isRecord(config.tools) &&
      (config.tools[TOOL_CALL_TOOL_NAME] === false || config.tools.tool_call === false);
}

function resolveToolLoadingWithDenials(
  config: AgentConfig,
  mode: RuntimeToolLoadingMode,
  provenance: RuntimeToolLoadingResolution["provenance"],
): RuntimeToolLoadingResolution {
  return {
    mode: mode !== "eager" &&
        (isToolSearchDenied(config) || mode === "proxy" && isToolCallDenied(config))
      ? "eager"
      : mode,
    provenance,
  };
}

/** Resolve tool loading without accepting request context as configuration. */
export function resolveRuntimeToolLoading(
  config: AgentConfig,
): RuntimeToolLoadingResolution {
  const operationalOverride =
    (config as RuntimeToolFilterConfig).__vfOperationalToolLoadingOverride;
  if (operationalOverride === "eager") {
    return {
      mode: operationalOverride,
      provenance: "host-operational-override",
    };
  }
  const hostRuntimeMode = (config as RuntimeToolFilterConfig).__vfToolLoadingMode;
  if (
    hostRuntimeMode === "eager" || hostRuntimeMode === "deferred" || hostRuntimeMode === "proxy"
  ) {
    return resolveToolLoadingWithDenials(config, hostRuntimeMode, "host-runtime-binding");
  }
  const authoredToolLoading = config.toolLoading;
  if (
    authoredToolLoading === "eager" || authoredToolLoading === "deferred" ||
    authoredToolLoading === "proxy"
  ) {
    return resolveToolLoadingWithDenials(config, authoredToolLoading, "authored-tool-loading");
  }
  return resolveToolLoadingWithDenials(
    config,
    config.tools === true ? "deferred" : "eager",
    "tools-selector",
  );
}

// A project server builds the coordinator's selection from declarations and
// additive grants. A filter from any other origin remains a run restriction.
type ProjectToolSelection = {
  sourceLimit?: readonly string[];
  delegates?: ReadonlySet<string>;
  allowlist?: readonly string[];
};
const projectSelections = createPrivateWeakStore<string[], ProjectToolSelection>();

function originalSourceLimit(names: string[] | undefined): readonly string[] | undefined {
  if (names === undefined) return undefined;
  const selection = projectSelections.get(names);
  return selection ? selection.sourceLimit : snapshotStringArray(names) ?? [];
}

/** Remember the limit in force before the handler added API and Studio tools. */
export function markProjectToolSelection(names: string[], previous?: string[]): string[] {
  projectSelections.set(names, { sourceLimit: originalSourceLimit(previous) });
  return names;
}

/** Bind the run restrictions to this invocation's filter, never the reusable agent. */
export function projectRunToolFilter(
  names: string[],
  previous: string[] | undefined,
  delegates: ReadonlySet<string>,
  allowlist: ReadonlySet<string> | null,
): string[] {
  const selection = [...names];
  projectSelections.set(selection, {
    sourceLimit: originalSourceLimit(previous),
    delegates,
    allowlist: allowlist ? [...allowlist] : undefined,
  });
  return selection;
}

export function getChildToolBoundary(names: string[] | undefined, toolName: string) {
  const boundary = names && projectSelections.get(names);
  return boundary?.delegates?.has(toolName) ? boundary : undefined;
}

export function getRuntimeAllowedRemoteTools(config: AgentConfig): string[] | undefined {
  const configWithRuntimeFilters = config as RuntimeToolFilterConfig;
  if (!Object.hasOwn(configWithRuntimeFilters, "__vfAllowedRemoteTools")) {
    return undefined;
  }
  const raw = configWithRuntimeFilters.__vfAllowedRemoteTools;
  const snapshot = snapshotStringArray(raw);
  if (!snapshot) return [];
  const boundary = projectSelections.get(raw as string[]);
  if (boundary) projectSelections.set(snapshot, boundary);
  return snapshot;
}

/** Maximum number of authored startup tool schemas. */
export const MAX_CONFIGURED_BOOTSTRAP_TOOLS = 16;

/** Snapshot an authored startup selection without widening its tool authorization. */
export function snapshotConfiguredToolBootstrapNames(
  value: unknown,
  field:
    | "bootstrapTools"
    | "optionalBootstrapTools"
    | `hostToolPolicy.optionalEagerToolsByScope.${"account" | "project"}` = "bootstrapTools",
): readonly string[] {
  if (value === undefined) return [];
  const names = ArrayIsArray(value) && value.length <= MAX_CONFIGURED_BOOTSTRAP_TOOLS
    ? snapshotStringArray(value)
    : undefined;
  if (names === undefined || names.length > MAX_CONFIGURED_BOOTSTRAP_TOOLS) {
    throw CONFIG_INVALID.create({
      detail: `${field} must contain at most 16 exact tool names`,
    });
  }
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (
      name === undefined || name.length === 0 || name.length > 512 || name === TOOL_SEARCH_TOOL_NAME
    ) {
      throw CONFIG_INVALID.create({
        detail: `${field} requires exact executable tool names, excluding veryfront__tool_search`,
      });
    }
  }
  return names;
}

/** Host-merged authored startup tools that provider schema capping must retain. */
export function getRuntimeRetainedBootstrapToolNames(config: AgentConfig): readonly string[] {
  return snapshotStringArray((config as RuntimeToolFilterConfig).__vfRetainedBootstrapToolNames) ??
    [];
}

export function getRuntimeToolBootstrapNames(config: AgentConfig): ReadonlySet<string> | undefined {
  const raw = (config as RuntimeToolFilterConfig).__vfToolBootstrapNames;
  const names = snapshotStringArray(raw);
  if (raw === undefined) return undefined;
  const bootstrapNames = new NativeSet<string>();
  if (names === undefined) return bootstrapNames;
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (name !== undefined) reflectApply(SetAdd, bootstrapNames, [name]);
  }
  return bootstrapNames;
}

/**
 * Return the tool schema target trusted preparation resolved for the run, for
 * a model whose runtime carries no Veryfront Cloud facts of its own.
 */
export function getRuntimeToolSchemaTarget(
  config: AgentConfig,
): ProviderToolSchemaTarget | undefined {
  const raw = (config as RuntimeToolFilterConfig).__vfToolSchemaTarget;
  if (raw === null || typeof raw !== "object") return undefined;
  const model: unknown = raw.model;
  const wireSurface: unknown = raw.wireSurface;
  if (typeof model !== "string" || model.length === 0) return undefined;
  return typeof wireSurface === "string" ? { model, wireSurface } : { model };
}

/** Return trusted run-scoped source policy; malformed internal state fails closed. */
export function getRuntimeSourceIntegrationPolicy(
  config: AgentConfig,
): SourceIntegrationPolicyManifest | undefined {
  return resolveEffectiveSourceIntegrationPolicy(
    (config as RuntimeToolFilterConfig).__vfSourceIntegrationPolicy,
  );
}

/** Read source policy stamped by the parent runtime into a tool execution context. */
export function getRuntimeSourceIntegrationPolicyFromContext(
  context: Record<string, unknown> | undefined,
): SourceIntegrationPolicyManifest | undefined {
  return resolveEffectiveSourceIntegrationPolicy(
    context?.[SOURCE_INTEGRATION_POLICY_CONTEXT_KEY],
  );
}

export function getRuntimeProviderTools(config: AgentConfig): string[] {
  return snapshotStringArray(config.providerTools) ?? [];
}

/** Return a supported trusted private exposure checkpoint. */
export function getRuntimeToolExposureCheckpoint(
  config: AgentConfig,
): ToolExposureCheckpoint | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfToolExposureCheckpoint;
  if (
    !isSupportedToolExposureCheckpointVersion(value?.version) ||
    !Array.isArray(value.loadedToolNames) ||
    !value.loadedToolNames.every(isValidToolExposureCheckpointName)
  ) {
    return undefined;
  }
  return value;
}

/**
 * Return the provider replay checkpoints the trusted host resolved for this run.
 *
 * The delivery is parsed and asserted reconstructible at request preparation;
 * `applyProviderReplayCheckpointsToMessages` re-asserts before use.
 */
export function getRuntimeProviderReplayCheckpoints(
  config: AgentConfig,
): readonly ProviderReplayCheckpoint[] | undefined {
  return (config as RuntimeToolFilterConfig).__vfProviderReplayCheckpoints;
}

/** Return the trusted durable assistant message id used for emitted replay state. */
export function getRuntimeProviderReplayCheckpointMessageId(
  config: AgentConfig,
): string | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfProviderReplayCheckpointMessageId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Return the trusted control-plane delegation names active for this run. */
export function getRuntimeProviderReplayInvokeAgentToolNames(
  config: AgentConfig,
): ProviderReplayInvokeAgentToolName[] {
  const value = (config as RuntimeToolFilterConfig).__vfProviderReplayInvokeAgentToolNames;
  if (!ArrayIsArray(value)) return [];
  const names: ProviderReplayInvokeAgentToolName[] = [];
  for (let index = 0; index < value.length; index++) {
    const name = value[index];
    let alreadyIncluded = false;
    for (let nameIndex = 0; nameIndex < names.length; nameIndex++) {
      if (names[nameIndex] === name) {
        alreadyIncluded = true;
        break;
      }
    }
    if (
      (name === "invoke_agent" || name === "veryfront__invoke_agent") &&
      !alreadyIncluded
    ) {
      appendPrivateArray(names, [name]);
    }
  }
  return names;
}

/** Return the trusted private provider replay checkpoint persistence hook. */
export function getRuntimeProviderReplayCheckpointPersister(
  config: AgentConfig,
): ((checkpoint: ProviderReplayCheckpoint) => void | Promise<void>) | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfPersistProviderReplayCheckpoint;
  return typeof value === "function" ? value : undefined;
}

/** Return the trusted hook that closes one provider response boundary. */
export function getRuntimeProviderReplayCheckpointTurnComplete(
  config: AgentConfig,
):
  | (
    (invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[]) => void | Promise<void>
  )
  | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfProviderReplayCheckpointTurnComplete;
  return typeof value === "function" ? value : undefined;
}

/** Return the trusted hook that aborts one provider response boundary. */
export function getRuntimeProviderReplayCheckpointTurnFailed(
  config: AgentConfig,
): ((failure?: ProviderReplayTurnFailure) => void | Promise<void>) | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfProviderReplayCheckpointTurnFailed;
  return typeof value === "function" ? value : undefined;
}

/** Return whether provider replay state must be durable before continuation. */
export function isRuntimeProviderReplayCheckpointPersistenceRequired(
  config: AgentConfig,
): boolean {
  return (config as RuntimeToolFilterConfig).__vfProviderReplayCheckpointPersistenceRequired ===
    true;
}

/** Return whether the trusted host requires checkpoint durability before continuation. */
export function isRuntimeToolExposureCheckpointPersistenceRequired(
  config: AgentConfig,
): boolean {
  return (config as RuntimeToolFilterConfig).__vfToolExposureCheckpointPersistenceRequired === true;
}

/** Return the trusted private checkpoint persistence hook. */
export function getRuntimeToolExposureCheckpointPersister(
  config: AgentConfig,
): ((checkpoint: ToolExposureCheckpoint) => void | Promise<void>) | undefined {
  const value = (config as RuntimeToolFilterConfig).__vfPersistToolExposureCheckpoint;
  return typeof value === "function" ? value : undefined;
}

export function getRuntimeForwardedIntegrationToolDefs(
  config: AgentConfig,
): ToolDefinition[] | undefined {
  const configWithFilters = config as RuntimeToolFilterConfig;
  const raw = configWithFilters.__vfForwardedIntegrationToolDefs;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw
    .filter(
      (
        def,
      ): def is NonNullable<RuntimeToolFilterConfig["__vfForwardedIntegrationToolDefs"]>[number] =>
        typeof def === "object" &&
        def !== null &&
        typeof def.name === "string" &&
        typeof def.description === "string",
    )
    .map((def) => {
      const registeredMcpServer = readRegisteredMcpServer(def);
      const definition: ToolDefinition = {
        ...(registeredMcpServer === undefined ? {} : { registeredMcpServer }),
        name: def.name,
        description: def.description,
        parameters: typeof def.parameters === "object" && def.parameters !== null &&
            !Array.isArray(def.parameters)
          ? def.parameters
          : { type: "object", properties: {} },
        ...(def.outputSchema && typeof def.outputSchema === "object" &&
            !Array.isArray(def.outputSchema)
          ? { outputSchema: def.outputSchema }
          : {}),
      };
      copyToolDiscoveryMetadata(def, definition);
      return definition;
    });
}
