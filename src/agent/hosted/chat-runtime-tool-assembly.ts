import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import {
  renamedPlatformToolNameCounterpart,
  resolveRenamedPlatformSelector,
  resolveRenamedPlatformToolName,
  withRenamedPlatformToolNames,
} from "#veryfront/tool/platform-tool-renames.ts";
import {
  canonicalPlatformHostTools,
  retainTrustedSkillLoaderAliases,
} from "../platform-host-tools.ts";
import { forEachPrivateArray } from "#veryfront/security/private-array.ts";
import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import {
  platformMcpLegacyName,
  withPlatformMcpPolicyAliases,
} from "../platform-mcp-tool-source.ts";
import { applySourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import {
  isReservedPlatformToolName,
  isToolAllowedBySourcePolicy,
} from "#veryfront/tool/platform-tool-policy.ts";
import { observePrivatePromise } from "#veryfront/security/private-promise.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createRemoteToolSourceOwner } from "#veryfront/tool/remote-tool-source-owner.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import {
  createRemoteMCPToolSource,
  createToolsFromHostDefinitions,
  type HostToolSet,
  type HostToolTraceAttributes,
  listProjectScopedRemoteToolNames,
  type ProjectScopedRemoteToolOptions,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  type ToolExecutionContext,
  type ToolSet,
  traceHostTools,
  type TraceHostToolsOptions,
} from "#veryfront/tool";
import {
  type DefaultResearchArtifactContext,
  readLatestConversationUserText,
  updateDefaultResearchArtifacts,
} from "../artifacts/default-research-artifact-support.ts";
import { type AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import type { StudioMcpTab } from "../project/live-studio-mcp-tools.ts";
import {
  createHostedProjectRemoteToolSource,
  createHostedProjectRemoteToolSources,
  type HostedProjectRemoteToolSourceMutationHandler,
  type HostedProjectRemoteToolSourcePrepareToolInput,
  type HostedProjectRemoteToolSourceProjectSwitchHandler,
  type HostedProjectRemoteToolSourceRetryPolicy,
} from "#veryfront/agent/hosted/project-remote-tool-source.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "#veryfront/agent/mcp-tool-policy.ts";
import { type RuntimeClientProfile } from "../runtime/client-profile.ts";
import {
  isRuntimeProviderSchemaHiddenTool,
  markRuntimeProviderSchemaHiddenTool,
} from "../runtime/local-tool.ts";
import { selectProviderCompatibleToolNames } from "../runtime/provider-tool-compat.ts";
import type { ProviderToolSchemaTarget } from "../runtime/model-resolution.ts";
import { getProviderNativeToolNames } from "../runtime/provider-native-tool-inventory.ts";
import { flattenSystemInstructions, withRuntimeToolInventory } from "../runtime/tool-inventory.ts";
import {
  createAgentKnowledgeSource,
  inheritAgentKnowledgeSource,
} from "#veryfront/agent/runtime/knowledge-tools.ts";
import {
  EMPTY_SKILL_MANIFEST_TOOL_NAMES,
  type HostedRuntimeAllowedToolNames,
  normalizeHostedRuntimeAllowedToolNames,
  resolveHostedRuntimeAllowedToolNames,
} from "./runtime-essential-tools.ts";
import { snapshotBroadToolLoading, snapshotScopedStartupTools } from "./scoped-startup-tools.ts";
import type { HostedSubmittedFormInputResult } from "./chat-runtime-contract.ts";
import {
  isIntegrationToolAllowedBySourcePolicy,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";
import type { RuntimeToolDiscoveryContext } from "../runtime/tool-discovery-context.ts";
import {
  type RuntimeToolLoadingMode,
  snapshotConfiguredToolBootstrapNames,
} from "../runtime/runtime-tool-config.ts";
import { TOOL_CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME } from "../runtime/tool-exposure.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import type { AgentConfig } from "../types.ts";
import {
  CANONICAL_FORM_INPUT_TOOL_ID,
  CANONICAL_LOAD_SKILL_TOOL_ID,
  FORM_INPUT_TOOL_ID,
  LOAD_SKILL_TOOL_ID,
} from "../platform-tool-names.ts";
import { inheritTerminalRunControl } from "../runtime/terminal-run-control.ts";

const apply = Reflect.apply;
const arrayIncludes = Array.prototype.includes;
const arraySort = Array.prototype.sort;
const objectEntries = Object.entries;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectSetPrototypeOf = Object.setPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const FRAMEWORK_KNOWLEDGE_TOOL_NAME = "veryfront__search_knowledge";

function ownEntries<T>(value: Record<string, T>): Array<[string, T]> {
  return apply(objectEntries, Object, [value]) as Array<[string, T]>;
}

function ownKeys<T>(value: Record<string, T>): string[] {
  return apply(objectKeys, Object, [value]) as string[];
}

function hasOwn<T>(value: Record<string, T>, key: PropertyKey): boolean {
  return apply(objectHasOwn, Object, [value, key]) as boolean;
}

function filterValues<T>(
  values: readonly T[],
  predicate: (value: T, index: number, array: readonly T[]) => unknown,
): T[] {
  const filtered: T[] = [];
  for (let index = 0; index < values.length; index++) {
    if (!objectHasOwn(values, index)) continue;
    const value = values[index]!;
    if (!predicate(value, index, values)) continue;
    defineOwnDataProperty(filtered, filtered.length, value, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return filtered;
}

function mapValues<T, U>(
  values: readonly T[],
  callback: (value: T, index: number, array: readonly T[]) => U,
): U[] {
  const mapped: U[] = [];
  for (let index = 0; index < values.length; index++) {
    defineOwnDataProperty(
      mapped,
      index,
      callback(values[index]!, index, values),
      { enumerable: true, configurable: true, writable: true },
    );
  }
  return mapped;
}

function sortValues<T>(values: T[], compare: (left: T, right: T) => number): T[] {
  return apply(arraySort, values, [compare]) as T[];
}

function includesValue<T>(values: readonly T[], value: T): boolean {
  return apply(arrayIncludes, values, [value]) as boolean;
}

function recordFromEntries<T>(entries: readonly (readonly [string, T])[]): Record<string, T> {
  const result: Record<string, T> = {};
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    defineOwnDataProperty(
      result,
      entry[0],
      entry[1],
      { enumerable: true, configurable: true, writable: true },
    );
  }
  return result;
}

function ownDataValue(value: HostToolSet[string], key: PropertyKey): unknown {
  try {
    const descriptor = apply(objectGetOwnPropertyDescriptor, Object, [value, key]);
    return descriptor && objectHasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function trustedHostToolNames(tools: HostToolSet): string[] {
  const trustedNames: string[] = [];
  const names = ownKeys(tools);
  forEachPrivateArray(names, (name) => {
    const descriptor = apply(objectGetOwnPropertyDescriptor, Object, [tools, name]);
    if (!descriptor || !objectHasOwn(descriptor, "value")) return;
    if (hasTrustedHostToolProvenance(descriptor.value)) {
      defineOwnDataProperty(trustedNames, trustedNames.length, name, {
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  });
  return trustedNames;
}

/** Context for hosted chat runtime tool assembly. */
export type HostedChatRuntimeToolAssemblyContext = DefaultResearchArtifactContext & {
  authToken: string;
  agentId?: string;
  projectId?: string | null;
  branchId?: string | null;
  model?: string;
  clientProfile?: RuntimeClientProfile | null;
  availableToolNames?: string[];
  availableSkillIds?: readonly string[];
  userId?: string | null;
  submittedFormInputResult?: HostedSubmittedFormInputResult;
};

/** Public API contract for hosted chat runtime allowed tool names. */
export type HostedChatRuntimeAllowedToolNames = HostedRuntimeAllowedToolNames;

/** Service-operator authorization ceiling for Framework-owned host tools. */
export type HostedHostToolPolicy = {
  readonly allow: readonly string[];
  /** Default discovery mode for broad chats without an authored loading mode or tool list. */
  readonly broadToolLoading?: "deferred" | "proxy";
  /** Additional startup preferences for broad deferred and proxy chats. Never grants tool access. */
  readonly optionalEagerToolsByScope?: {
    readonly account?: readonly string[];
    readonly project?: readonly string[];
  };
};

/** Result returned from hosted chat runtime tool assembly. */
export type HostedChatRuntimeToolAssemblyResult = {
  /** Exact project-source restriction captured for this runtime assembly. */
  readonly sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  runtimeTools: ToolSet;
  remoteToolSources: RemoteToolSource[];
  /** Release only the remote sources created by this assembly. */
  closeRemoteToolSources?: () => Promise<void>;
  /** API-backed source used for framework research artifact mirroring. */
  researchArtifactRemoteToolSource?: RemoteToolSource;
  localToolNames: string[];
  remoteToolNames: string[];
  /** Names observed on the authenticated Veryfront API source, not on project-configured sources. */
  trustedPlatformRemoteToolNames?: string[];
  providerToolNames: string[];
  availableToolNames: string[];
  modelVisibleToolNames?: string[];
  toolLoadingMode: RuntimeToolLoadingMode;
  /** Tool schema target the assembly's eager preselection was capped for. */
  toolSchemaTarget?: ProviderToolSchemaTarget;
  /** Tool-limit slots eager preselection kept for runtime-appended schemas. */
  reservedToolSlots?: number;
  compatibleRemoteToolNames: string[];
  systemInstructions: string;
  /** Structured system messages preserved for provider dispatch. */
  systemMessages?: ChatSystemMessage[];
};

/** Input payload for prepare hosted chat runtime tool assembly. */
export type PrepareHostedChatRuntimeToolAssemblyInput<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
> = {
  taskContext: HostedChatRuntimeToolAssemblyContext;
  instructions: string | readonly ChatSystemMessage[];
  /** Re-render instructions after final source/provider tool visibility is known. */
  renderInstructions?: (
    modelVisibleToolNames: readonly string[],
  ) => string | readonly ChatSystemMessage[];
  localTools: HostToolSet;
  hostToolPolicy?: HostedHostToolPolicy;
  apiUrl: string;
  apiMcpUrl: string;
  studioMcpUrl?: string | null;
  /**
   * Set for a run that resolves Studio project references itself (one with a
   * delegated user grant): Studio MCP requests then tell Studio to skip its
   * own lookup with the run token. Valid only together with a
   * `prepareRemoteToolInput` that resolves the project of `studio_open_project`
   * and `studio_navigate` before forwarding; otherwise Studio would skip the
   * lookup for a reference nobody resolved.
   */
  studioProjectReferencesResolved?: boolean;
  /**
   * The workspace tabs the Studio chat request carried. They reach Studio MCP as a header, so
   * `studio_current_location` answers from the request rather than from what the model remembers.
   */
  studioTabs?: readonly StudioMcpTab[];
  mcpServers?: readonly AgentServiceMcpServerConfig[];
  /**
   * Integration tools the control plane resolved for this run, already verified
   * upstream. They widen the Veryfront API MCP allowlist for this run only.
   */
  serverResolvedIntegrationToolNames?: readonly string[];
  conversationId?: string;
  allowedToolNames?: HostedChatRuntimeAllowedToolNames;
  /**
   * Tool names the agent configuration denied explicitly (`false` entries).
   * Removed from the host tool set before runtime-essential preservation, so
   * a denied skill loader cannot be re-added on the hosted path.
   */
  deniedToolNames?: readonly string[];
  allowedProviderToolNames?: HostedChatRuntimeAllowedToolNames;
  /**
   * Provider-native tools the run's model supports, resolved where the run's
   * routing and served catalog are known. Defaults to the inventory for
   * `taskContext.model` as written.
   */
  providerNativeToolNames?: readonly string[];
  /**
   * Runtime model ID and gateway wire surface the run converts tool schemas
   * for, resolved where the run's routing and served catalog are known. Eager
   * preselection applies that target's tool limit. Defaults to
   * `taskContext.model` as written.
   */
  toolSchemaTarget?: ProviderToolSchemaTarget;
  /**
   * Slots under the tool limit kept for schemas the runtime appends after
   * preselection, such as the tool-result reader.
   */
  reservedToolSlots?: number;
  /**
   * Include runtime-essential tools when `allowedToolNames` is an empty set.
   * Non-empty selectors remain restrictive.
   */
  includeRuntimeEssentialToolsWhenEmpty?: boolean;
  /**
   * The agent declared `tools: false`. Provider-native tools stay
   * provider-native: no host fallback (such as the local `web_fetch`) is added.
   */
  closedToolSelector?: boolean;
  sourceProviderToolNames?: readonly string[];
  /** Authored tool schema loading mode, resolved before legacy selector defaults. */
  toolLoading?: RuntimeToolLoadingMode;
  /** Exact authored startup schemas, constrained by the authorized catalog. */
  bootstrapTools?: RuntimeAgentConfig["bootstrapTools"];
  optionalBootstrapTools?: RuntimeAgentConfig["optionalBootstrapTools"];
  /** Authored framework knowledge selector supplied by trusted agent config. */
  knowledge?: AgentConfig["knowledge"];
  projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
  createRemoteToolSource?: (
    config: RemoteMCPToolSourceConfig,
    server?: AgentServiceMcpServerConfig,
  ) => RemoteToolSource;
  traceLocalTools?: TraceHostToolsOptions<TTraceAttributes>;
  traceRemoteTools?: TraceHostToolsOptions["trace"];
  getProjectId?: () => string | null | undefined;
  getActiveBranchId?: () => string | null | undefined;
  prepareRemoteToolInput?: HostedProjectRemoteToolSourcePrepareToolInput;
  shouldRetryWithRemoteTool?: HostedProjectRemoteToolSourceRetryPolicy;
  onSteeringMutation?: HostedProjectRemoteToolSourceMutationHandler;
  onStudioProjectSwitch?: HostedProjectRemoteToolSourceProjectSwitchHandler;
  preloadLatestConversationUserText?: boolean;
  /**
   * Per-run tool activation context. When its `activatedRemoteToolNames` Set is
   * present, it is passed by reference to every remote tool source as the live
   * execution gate, so growing the Set exposes tools without re-creating the
   * sources. Deprecated: no framework path populates this. It is retained
   * because `PrepareHostedChatRuntimeToolAssemblyInput` is public API.
   *
   * @deprecated Use `veryfront__tool_search` deferred loading. See
   * `docs/architecture/28-model-driven-tool-discovery.md`.
   */
  toolDiscoveryContext?: RuntimeToolDiscoveryContext;
  /** Exact project-source restriction applied before tool inventory is exposed. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
};

/** @internal Tool assembly with executor-local facades, without private transport configuration. */
export type PrepareFacadedHostedChatRuntimeToolAssemblyInput<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
> =
  & Omit<
    PrepareHostedChatRuntimeToolAssemblyInput<TTraceAttributes>,
    | "taskContext"
    | "apiUrl"
    | "apiMcpUrl"
    | "studioMcpUrl"
    | "studioProjectReferencesResolved"
    // Where the user is only ever leaves the runtime as a Studio MCP header, so it stays
    // with the rest of the transport configuration the facade does not carry.
    | "studioTabs"
    | "mcpServers"
    | "createRemoteToolSource"
    | "preloadLatestConversationUserText"
  >
  & {
    taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">;
    remoteToolSources: readonly RemoteToolSource[];
    signal: AbortSignal;
    loadLatestConversationUserText?: (signal: AbortSignal) => Promise<string | null>;
    hostedKnowledgeContext?: HostedKnowledgeExecutionContext;
  };

type FacadedHostedChatRuntimeToolAssemblyResult = HostedChatRuntimeToolAssemblyResult & {
  normalizedAllowedToolNames: ReadonlySet<string> | null;
  authorizedToolNames: string[];
};

/**
 * Widen the Veryfront API MCP server's allowlist with a run's server-resolved
 * integration tools.
 *
 * The product policy that hosts ship is a static allowlist, so a project's
 * connected integration tools are absent from it by construction. This adds
 * exactly the names the control plane resolved for this run, and only to the
 * `veryfront-api` server. A server that denies a name keeps denying it, and an
 * unrestricted server (no `allow`) is left alone because it already permits
 * everything.
 */
export function augmentVeryfrontApiMcpServerPolicy(
  mcpServers: readonly AgentServiceMcpServerConfig[] | undefined,
  integrationToolNames: readonly string[] | undefined,
): readonly AgentServiceMcpServerConfig[] | undefined {
  if (!mcpServers || !integrationToolNames || integrationToolNames.length === 0) {
    return mcpServers;
  }

  return mapValues(mcpServers, (server) => {
    if (server.kind !== "veryfront-api" || !server.toolPolicy?.allow) {
      return server;
    }
    const denied = createPrivateSet(server.toolPolicy.deny ?? []);
    const allow = createPrivateSet(server.toolPolicy.allow);
    for (const toolName of integrationToolNames) {
      if (!denied.has(toolName)) allow.add(toolName);
    }
    return {
      ...server,
      toolPolicy: { ...server.toolPolicy, allow: [...allow] },
    };
  });
}

function withoutDeniedHostTools(
  tools: HostToolSet,
  deniedToolNames: readonly string[] | undefined,
  projectToolNames: ReadonlySet<string>,
  explicitAllowedToolNames: ReadonlySet<string> | null,
): HostToolSet {
  if (!deniedToolNames?.length) {
    return tools;
  }
  const denied = createPrivateSet(deniedToolNames);
  const platformDenied = createPrivateSet(
    filterValues(
      withPlatformMcpPolicyAliases({
        deny: platformDeniedToolNameCandidates(deniedToolNames, projectToolNames),
      })?.deny ?? [],
      // An explicit selection never lifts a denial of a renamed platform tool.
      (name) =>
        renamedPlatformToolNameCounterpart(name) !== undefined || denied.has(name) ||
        !explicitAllowedToolNames?.has(name),
    ),
  );
  return recordFromEntries(
    filterValues(ownEntries(tools), (entry) => {
      const shortName = ownDataValue(entry[1], "shortName");
      return !denied.has(entry[0]) &&
        (!hasTrustedHostToolProvenance(entry[1]) || !platformDenied.has(entry[0])) &&
        (typeof shortName !== "string" || !denied.has(shortName) ||
          (hasTrustedHostToolProvenance(entry[1]) && explicitAllowedToolNames?.has(entry[0])));
    }),
  );
}

/**
 * Explicit denials must also hold on the remote path: `allowedToolNames` can
 * be null (no filtering), so a denied MCP-backed tool would stay discoverable
 * and executable. The deny wrapper filters listings and rejects execution.
 */
function withoutDeniedRemoteTool(
  source: RemoteToolSource,
  deniedToolNames: readonly string[] | undefined,
  projectToolNames?: ReadonlySet<string>,
  platformSource = hasTrustedPlatformSource(source),
  innerBoundary = false,
  explicitAllowedToolNames: ReadonlySet<string> | null = null,
): RemoteToolSource {
  if (!deniedToolNames?.length) {
    return source;
  }
  const exactDeny = mapValues(deniedToolNames, (name) => name);
  const exactDenied = createPrivateSet(exactDeny);
  const platformDeny = filterValues(
    withPlatformMcpPolicyAliases({
      deny: platformDeniedToolNameCandidates(exactDeny, projectToolNames),
    })?.deny ?? [],
    (name) => {
      // An explicit selection never lifts a denial of a renamed platform tool:
      // a denial of either name, in either spelling, holds under both names.
      if (renamedPlatformToolNameCounterpart(name) !== undefined) return true;
      const canonicalName = `veryfront__${platformMcpLegacyName(name)}`;
      if (
        innerBoundary && explicitAllowedToolNames?.has(canonicalName) &&
        !exactDenied.has(canonicalName)
      ) return false;
      return exactDenied.has(name) || !explicitAllowedToolNames?.has(name);
    },
  );
  const deny = platformSource
    ? (innerBoundary ? platformDeny : [...exactDeny, ...platformDeny])
    : exactDeny;
  return wrapRemoteToolSourceWithMcpPolicy(source, { deny }, {
    deniedDetail: (toolName) => `Tool "${toolName}" is denied by the agent configuration`,
  });
}

function withoutDeniedRemoteTools(
  sources: RemoteToolSource[],
  deniedToolNames: readonly string[] | undefined,
  projectToolNames: ReadonlySet<string>,
  explicitAllowedToolNames: ReadonlySet<string> | null,
): RemoteToolSource[] {
  return mapValues(
    sources,
    (source) =>
      withoutDeniedRemoteTool(
        source,
        deniedToolNames,
        projectToolNames,
        undefined,
        false,
        explicitAllowedToolNames,
      ),
  );
}

function applyHostedHostToolPolicy(
  tools: HostToolSet,
  policy: HostedHostToolPolicy | undefined,
  deniedToolNames: readonly string[] | undefined,
): HostToolSet {
  if (policy === undefined) {
    return tools;
  }
  const allowed = createPrivateSet(policy.allow);
  const selectedTools = recordFromEntries(
    filterValues(ownEntries(tools), (entry) => {
      const shortName = ownDataValue(entry[1], "shortName");
      if (allowed.has(entry[0]) || (typeof shortName === "string" && allowed.has(shortName))) {
        return true;
      }
      return entry[0] === CANONICAL_FORM_INPUT_TOOL_ID &&
        allowed.has(FORM_INPUT_TOOL_ID) &&
        hasTrustedHostToolProvenance(entry[1]) &&
        !isProjectOwnedLocalToolName(tools, FORM_INPUT_TOOL_ID);
    }),
  );
  return retainTrustedSkillLoaderAliases({
    tools: selectedTools,
    originalTools: tools,
    deniedToolNames,
  });
}

function activeProjectId(
  taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">,
): string | null {
  return taskContext.projectId || null;
}

function scopedStartupTools(
  policy: HostedHostToolPolicy | undefined,
  taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">,
): readonly string[] {
  const scopes = snapshotScopedStartupTools(policy);
  return (activeProjectId(taskContext) === null ? scopes?.account : scopes?.project) ?? [];
}

function activeBranchId(
  taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">,
): string | null {
  return taskContext.branchId ?? null;
}

function hasSubmittedFormInputResult(
  taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">,
): boolean {
  return taskContext.submittedFormInputResult !== undefined;
}

function filterPostFormInputLocalTools(
  tools: HostToolSet,
  taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken">,
): HostToolSet {
  if (!hasSubmittedFormInputResult(taskContext)) {
    return tools;
  }

  const blockedToolNames = createPrivateSet([
    "form_input",
    "load_skill",
    "veryfront__form_input",
    "veryfront__load_skill",
  ]);
  return recordFromEntries(
    filterValues(
      ownEntries(tools),
      (entry) => !blockedToolNames.has(entry[0]) || !hasTrustedHostToolProvenance(entry[1]),
    ),
  );
}

function resolveOwnerScopedToolName(input: {
  toolName: string;
  agentId?: string;
  localTools: HostToolSet;
}): string {
  if (input.agentId === undefined) {
    return input.toolName;
  }

  const entries = ownEntries(input.localTools);
  for (let index = 0; index < entries.length; index++) {
    const pair = entries[index];
    if (pair === undefined) continue;
    const registeredName = pair[0];
    const tool = pair[1];
    if (
      ownDataValue(tool, "ownerAgentId") === input.agentId &&
      ownDataValue(tool, "shortName") === input.toolName
    ) {
      return registeredName;
    }
  }

  return input.toolName;
}

/** @internal Normalize selectors against the owning agent's local tool catalog. */
export function resolveOwnerScopedToolNames(input: {
  toolNames: HostedChatRuntimeAllowedToolNames | undefined;
  agentId?: string;
  localTools: HostToolSet;
}): HostedChatRuntimeAllowedToolNames | undefined {
  const toolNames = normalizeHostedRuntimeAllowedToolNames(input.toolNames);
  if (toolNames === null) {
    return input.toolNames;
  }

  const resolvedToolNames = createPrivateSet<string>();
  for (const toolName of toolNames) {
    resolvedToolNames.add(
      resolveOwnerScopedToolName({
        toolName,
        agentId: input.agentId,
        localTools: input.localTools,
      }),
    );
  }

  return resolvedToolNames;
}

/** Filter hosted chat runtime local tools. */
export function filterHostedChatRuntimeLocalTools(input: {
  tools: HostToolSet;
  allowedToolNames?: HostedChatRuntimeAllowedToolNames;
  sourceProviderToolNames?: readonly string[];
}): HostToolSet {
  const allowedToolNames = normalizeHostedRuntimeAllowedToolNames(input.allowedToolNames);
  const entries = filterValues(
    ownEntries(input.tools),
    (entry) =>
      isHostedLocalToolSelected({
        toolName: entry[0],
        tool: entry[1],
        tools: input.tools,
        allowedToolNames,
      }),
  );

  return recordFromEntries(sortValues(entries, (left, right) => compareStrings(left[0], right[0])));
}

function isProjectOwnedLocalToolName(tools: HostToolSet, toolName: string): boolean {
  if (!hasOwn(tools, toolName)) return false;
  const tool = tools[toolName];
  return tool !== undefined && !hasTrustedHostToolProvenance(tool);
}

function isHostedLocalToolSelected(input: {
  toolName: string;
  tool: HostToolSet[string];
  tools: HostToolSet;
  allowedToolNames: ReadonlySet<string> | null;
}): boolean {
  if (input.allowedToolNames === null) return true;
  if (input.allowedToolNames.has(input.toolName)) return true;
  const siblingToolName = siblingHostedRuntimeSkillLoaderToolName(input.toolName);
  if (
    siblingToolName !== undefined &&
    input.allowedToolNames.has(siblingToolName) &&
    hasTrustedHostToolProvenance(input.tool) &&
    !isProjectOwnedLocalToolName(input.tools, siblingToolName)
  ) {
    return true;
  }
  return input.toolName === CANONICAL_FORM_INPUT_TOOL_ID &&
    input.allowedToolNames.has(FORM_INPUT_TOOL_ID) &&
    hasTrustedHostToolProvenance(input.tool) &&
    !isProjectOwnedLocalToolName(input.tools, FORM_INPUT_TOOL_ID);
}

function shouldIncludeHostedWebFetchFallback(input: {
  localTools: HostToolSet;
  sourceProviderToolNames: Set<string>;
  allowedToolNames: ReadonlySet<string> | null;
  allowedProviderToolNames: ReadonlySet<string> | null;
}): boolean {
  if (!hasOwn(input.localTools, "web_fetch")) {
    return false;
  }
  if (input.allowedProviderToolNames !== null) {
    return input.allowedProviderToolNames.has("web_fetch");
  }
  if (input.allowedToolNames !== null) {
    return input.allowedToolNames.has("web_fetch");
  }
  return input.sourceProviderToolNames.has("web_fetch");
}

function isTrustedHostedRuntimeTool(tools: ToolSet, toolName: string): boolean {
  const tool = tools[toolName];
  return tool !== undefined && hasTrustedHostToolProvenance(tool);
}

function selectHostedRuntimeBootstrapToolNames(input: {
  toolNames: readonly string[];
  runtimeTools: ToolSet;
  explicitAllowedToolNames: ReadonlySet<string> | null;
}): string[] {
  const available = createPrivateSet(input.toolNames);
  const explicitAllowedToolNames = input.explicitAllowedToolNames;
  if (explicitAllowedToolNames !== null) {
    const allowsLegacyLoader = explicitAllowedToolNames.has(LOAD_SKILL_TOOL_ID);
    const allowsCanonicalLoader = explicitAllowedToolNames.has(CANONICAL_LOAD_SKILL_TOOL_ID);
    if (allowsLegacyLoader && !allowsCanonicalLoader) {
      if (
        available.has(LOAD_SKILL_TOOL_ID) &&
        isTrustedHostedRuntimeTool(input.runtimeTools, LOAD_SKILL_TOOL_ID)
      ) {
        return [LOAD_SKILL_TOOL_ID];
      }
      if (
        available.has(CANONICAL_LOAD_SKILL_TOOL_ID) &&
        isTrustedHostedRuntimeTool(input.runtimeTools, CANONICAL_LOAD_SKILL_TOOL_ID)
      ) {
        return [CANONICAL_LOAD_SKILL_TOOL_ID];
      }
    }
    if (
      allowsCanonicalLoader && !allowsLegacyLoader &&
      available.has(CANONICAL_LOAD_SKILL_TOOL_ID)
    ) {
      return [CANONICAL_LOAD_SKILL_TOOL_ID];
    }
  }
  if (available.has(CANONICAL_LOAD_SKILL_TOOL_ID)) return [CANONICAL_LOAD_SKILL_TOOL_ID];
  if (available.has(LOAD_SKILL_TOOL_ID)) return [LOAD_SKILL_TOOL_ID];
  return [];
}

function isHostedRuntimeSkillLoaderToolName(toolName: string): boolean {
  return toolName === LOAD_SKILL_TOOL_ID || toolName === CANONICAL_LOAD_SKILL_TOOL_ID;
}

function siblingHostedRuntimeSkillLoaderToolName(toolName: string): string | undefined {
  switch (toolName) {
    case LOAD_SKILL_TOOL_ID:
      return CANONICAL_LOAD_SKILL_TOOL_ID;
    case CANONICAL_LOAD_SKILL_TOOL_ID:
      return LOAD_SKILL_TOOL_ID;
    default:
      return undefined;
  }
}

function hideUnselectedHostedRuntimeSkillLoaderSchema(
  tools: ToolSet,
  bootstrapToolNames: readonly string[],
): ToolSet {
  const selectedLoaders = createPrivateSet(bootstrapToolNames);
  const selectedLoaderCount = filterValues(
    bootstrapToolNames,
    isHostedRuntimeSkillLoaderToolName,
  ).length;
  if (selectedLoaderCount !== 1) return tools;

  for (const toolName of [LOAD_SKILL_TOOL_ID, CANONICAL_LOAD_SKILL_TOOL_ID]) {
    if (selectedLoaders.has(toolName)) continue;
    const tool = tools[toolName];
    if (tool === undefined) continue;
    if (!hasTrustedHostToolProvenance(tool)) continue;
    markRuntimeProviderSchemaHiddenTool(tool);
  }

  return tools;
}

function hasHostedRuntimeDeferredTool(input: {
  toolNames: readonly string[];
  runtimeTools: ToolSet;
  bootstrapToolNames: readonly string[];
}): boolean {
  const selectedBootstrapNames = createPrivateSet(input.bootstrapToolNames);
  for (let index = 0; index < input.toolNames.length; index++) {
    const toolName = input.toolNames[index];
    if (toolName === undefined || selectedBootstrapNames.has(toolName)) continue;
    const localTool = input.runtimeTools[toolName];
    if (
      isHostedRuntimeSkillLoaderToolName(toolName) &&
      localTool !== undefined &&
      hasTrustedHostToolProvenance(localTool)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export type HostedKnowledgeExecutionContext = Pick<
  ToolExecutionContext,
  | "authToken"
  | "projectId"
  | "projectSlug"
  | "apiUrl"
  | "productionMode"
  | "releaseId"
  | "branch"
  | "environmentName"
>;

type HostedKnowledgeSourceTaskContext = Omit<HostedChatRuntimeToolAssemblyContext, "authToken"> & {
  authToken?: string;
};

type HostedKnowledgeSourceContext =
  | HostedKnowledgeSourceTaskContext
  | HostedKnowledgeExecutionContext;

function knowledgeContextValue<K extends keyof ToolExecutionContext>(
  context: HostedKnowledgeSourceContext,
  key: K,
): ToolExecutionContext[K] | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(context, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function withHostedKnowledgeExecutionContext(
  context: ToolExecutionContext | undefined,
  taskContext: HostedKnowledgeSourceContext,
): ToolExecutionContext {
  const branch = "branchId" in taskContext
    ? taskContext.branchId
    : knowledgeContextValue(taskContext, "branch");
  const authToken = knowledgeContextValue(taskContext, "authToken");
  const projectId = knowledgeContextValue(taskContext, "projectId");
  const projectSlug = knowledgeContextValue(taskContext, "projectSlug");
  const productionMode = knowledgeContextValue(taskContext, "productionMode");
  const releaseId = knowledgeContextValue(taskContext, "releaseId");
  const environmentName = knowledgeContextValue(taskContext, "environmentName");
  const apiUrl = knowledgeContextValue(taskContext, "apiUrl");
  return inheritTerminalRunControl(context, {
    ...(context ?? {}),
    authToken: typeof authToken === "string" && authToken ? authToken : undefined,
    apiUrl: typeof apiUrl === "string" && apiUrl ? apiUrl : undefined,
    projectId: projectId ?? undefined,
    projectSlug: typeof projectSlug === "string" && projectSlug ? projectSlug : undefined,
    productionMode: typeof productionMode === "boolean" ? productionMode : undefined,
    releaseId: typeof releaseId === "string" || releaseId === null ? releaseId : undefined,
    environmentName: typeof environmentName === "string" || environmentName === null
      ? environmentName
      : undefined,
    branch: branch ?? null,
  });
}

function createHostedKnowledgeSource(
  knowledge: AgentConfig["knowledge"] | undefined,
  getTaskContext: () => HostedKnowledgeSourceContext,
  agentId: string | undefined,
): RemoteToolSource | undefined {
  const source = createAgentKnowledgeSource({
    system: "",
    tools: true,
    knowledge,
  }, agentId);
  if (source === undefined) return undefined;
  return inheritAgentKnowledgeSource(source, {
    ...source,
    listTools: (context) =>
      source.listTools(withHostedKnowledgeExecutionContext(context, getTaskContext())),
    executeTool: (name, input, context) =>
      source.executeTool(
        name,
        input,
        withHostedKnowledgeExecutionContext(context, getTaskContext()),
      ),
  });
}

function assertNoLocalFrameworkKnowledgeToolShadow(input: {
  knowledgeSource: RemoteToolSource | undefined;
  localTools: HostToolSet;
}): void {
  if (input.knowledgeSource === undefined) {
    return;
  }
  if (!hasOwn(input.localTools, FRAMEWORK_KNOWLEDGE_TOOL_NAME)) {
    return;
  }
  throw CONFIG_INVALID.create({
    detail:
      `Local tool "${FRAMEWORK_KNOWLEDGE_TOOL_NAME}" conflicts with the agent knowledge scope. ` +
      "Rename the local tool or remove the knowledge selector.",
  });
}

/**
 * Selectors in the reserved platform namespace name a platform tool, so a
 * selector for the previous name of a renamed tool reads as its current name.
 * A bare selector may name a project tool or a tool of another server and is
 * kept exactly as written. A trusted host binding that carries either name of
 * the pair is the tool served, so the selector resolves to the name it carries.
 */
function currentHostedAllowedToolNames(
  toolNames: HostedChatRuntimeAllowedToolNames | undefined,
  localTools: HostToolSet,
): HostedChatRuntimeAllowedToolNames | undefined {
  const names = normalizeHostedRuntimeAllowedToolNames(toolNames);
  if (names === null) return toolNames;
  const trustedBindings = createPrivateSet(trustedHostToolNames(localTools));
  const isTrustedBinding = (name: string) => trustedBindings.has(name);
  const current = createPrivateSet<string>();
  for (const name of names) {
    current.add(resolveRenamedPlatformSelector(name, isTrustedBinding, isTrustedBinding));
  }
  return current;
}

/**
 * The other names of the renamed platform tools that trusted host bindings
 * carry. A binding serves its tool, so the platform catalog does not serve the
 * same tool again under the other name of the pair.
 */
function renamedNamesServedByHostBindings(localTools: HostToolSet): string[] {
  const served: string[] = [];
  forEachPrivateArray(trustedHostToolNames(localTools), (name) => {
    const counterpart = isReservedPlatformToolName(name)
      ? renamedPlatformToolNameCounterpart(name)
      : undefined;
    if (counterpart !== undefined && !hasOwn(localTools, counterpart)) {
      served[served.length] = counterpart;
    }
  });
  return served;
}

/** Hide the skill tools of the trusted platform sources from a run that has no skills. */
function withoutPlatformSkillTools(sources: RemoteToolSource[]): RemoteToolSource[] {
  return mapValues(
    sources,
    (source) =>
      hasTrustedPlatformSource(source)
        ? wrapRemoteToolSourceWithMcpPolicy(source, { deny: [...EMPTY_SKILL_MANIFEST_TOOL_NAMES] })
        : source,
  );
}

/** Hide from the trusted platform sources the tools that host bindings serve. */
function withoutHostBoundRenamedTools(
  sources: RemoteToolSource[],
  localTools: HostToolSet,
): RemoteToolSource[] {
  const deny = renamedNamesServedByHostBindings(localTools);
  if (deny.length === 0) return sources;
  return mapValues(
    sources,
    (source) =>
      hasTrustedPlatformSource(source)
        ? wrapRemoteToolSourceWithMcpPolicy(source, { deny })
        : source,
  );
}

/**
 * The selectors as the trusted platform catalog serves them. A selector for
 * the current name of a renamed platform tool becomes the previous name when
 * the trusted platform catalog lists the tool only under that name. Every
 * other selector is kept exactly as written.
 */
function catalogListedAllowedToolNames(
  allowedToolNames: ReadonlySet<string> | null,
  authorizedToolNames: readonly string[],
  trustedPlatformRemoteToolNames: readonly string[],
): ReadonlySet<string> | null {
  if (allowedToolNames === null) return null;
  const listed = createPrivateSet<string>();
  for (const name of allowedToolNames) {
    listed.add(
      resolveRenamedPlatformToolName(
        name,
        (candidate) =>
          candidate === name
            ? includesValue(authorizedToolNames, candidate)
            : includesValue(trustedPlatformRemoteToolNames, candidate),
      ),
    );
  }
  return listed;
}

/**
 * The selectors one remote source is held to. On the trusted platform source a
 * selector for either name of a renamed tool admits that tool. Every other
 * source is held to the exact names.
 */
function allowedToolNamesForSource(
  source: RemoteToolSource,
  allowedToolNames: ReadonlySet<string> | null,
): ReadonlySet<string> | null {
  if (allowedToolNames === null || !hasTrustedPlatformSource(source)) return allowedToolNames;
  return createPrivateSet(withRenamedPlatformToolNames([...allowedToolNames]));
}

/**
 * Denied names that may apply to a platform tool. A denial that names a
 * project tool applies to that tool, not to a platform tool of the same name.
 * The other name of a renamed platform tool is always a platform name, so it
 * is kept: a denial of either name denies the platform tool under both.
 */
function platformDeniedToolNameCandidates(
  deniedToolNames: readonly string[],
  projectToolNames: ReadonlySet<string> | undefined,
): string[] {
  const candidates: string[] = [];
  for (let index = 0; index < deniedToolNames.length; index++) {
    const name = deniedToolNames[index];
    if (name === undefined) continue;
    if (!projectToolNames?.has(name)) {
      candidates[candidates.length] = name;
      continue;
    }
    const renamed = renamedPlatformToolNameCounterpart(name);
    if (renamed !== undefined) candidates[candidates.length] = renamed;
  }
  return candidates;
}

function startConversationHistoryRead(input: Parameters<typeof readLatestConversationUserText>[0]) {
  const controller = new AbortController();
  const text = readLatestConversationUserText(input, controller.signal);
  return { controller, text };
}

type HostedCatalogRunContext = Pick<ToolExecutionContext, "runId" | "runIdBindsToolAuthorization">;

async function prepareHostedChatRuntimeToolAssemblyInternal<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input:
    | PrepareHostedChatRuntimeToolAssemblyInput<TTraceAttributes>
    | PrepareFacadedHostedChatRuntimeToolAssemblyInput<TTraceAttributes>,
  configDerivedSelector: boolean,
  catalogRunContext?: HostedCatalogRunContext,
): Promise<FacadedHostedChatRuntimeToolAssemblyResult> {
  const projectToolNames = createPrivateSet<string>();
  const projectToolKeys = ownKeys(input.localTools);
  for (let index = 0; index < projectToolKeys.length; index++) {
    if (!objectHasOwn(projectToolKeys, index)) continue;
    const name = projectToolKeys[index]!;
    const definition = ownDataValue(input.localTools, name);
    if (typeof definition !== "object" || definition === null) continue;
    const owner = ownDataValue(definition, "ownerAgentId");
    if (
      !name.includes("__") && !hasTrustedHostToolProvenance(definition) &&
      (owner === undefined || owner === input.taskContext.agentId)
    ) {
      projectToolNames.add(name);
      const shortName = ownDataValue(definition, "shortName");
      if (
        owner === input.taskContext.agentId && typeof shortName === "string" &&
        !shortName.includes("__")
      ) projectToolNames.add(shortName);
    }
  }
  // Denials stay exactly as written: the platform filters below apply a
  // denial of either name of a renamed platform tool to the platform tool only.
  const requestedAllowedToolNames = currentHostedAllowedToolNames(
    input.allowedToolNames,
    input.localTools,
  );
  const deniedToolNames = input.deniedToolNames;
  let knowledgeSource: RemoteToolSource | undefined;
  if ("remoteToolSources" in input) {
    const brokerKnowledgeContext = input.hostedKnowledgeContext;
    knowledgeSource = brokerKnowledgeContext === undefined
      ? undefined
      : createHostedKnowledgeSource(
        input.knowledge,
        () => brokerKnowledgeContext,
        input.taskContext.agentId,
      );
  } else {
    knowledgeSource = createHostedKnowledgeSource(input.knowledge, () => ({
      ...input.taskContext,
      apiUrl: input.apiUrl,
    }), input.taskContext.agentId);
  }
  const explicitAllowedToolNames = normalizeHostedRuntimeAllowedToolNames(
    requestedAllowedToolNames,
  );
  const authorizedLocalTools = withoutDeniedHostTools(
    applyHostedHostToolPolicy(input.localTools, input.hostToolPolicy, deniedToolNames),
    deniedToolNames,
    projectToolNames,
    explicitAllowedToolNames,
  );
  const ownerScopedAllowedToolNames = resolveOwnerScopedToolNames({
    toolNames: requestedAllowedToolNames,
    agentId: input.taskContext.agentId,
    localTools: authorizedLocalTools,
  });
  const normalizedAllowedToolNames = normalizeHostedRuntimeAllowedToolNames(
    ownerScopedAllowedToolNames,
  );
  const bootstrapAllowedToolNames = normalizedAllowedToolNames ??
    (input.hostToolPolicy === undefined ? null : createPrivateSet(input.hostToolPolicy.allow));
  const localAllowedToolNames = resolveHostedRuntimeAllowedToolNames({
    allowedToolNames: normalizedAllowedToolNames,
    localToolNames: ownKeys(authorizedLocalTools),
    trustedLocalToolNames: trustedHostToolNames(authorizedLocalTools),
    availableSkillIds: input.taskContext.availableSkillIds,
    configDerivedSelector: configDerivedSelector ||
      (input.includeRuntimeEssentialToolsWhenEmpty === true &&
        normalizedAllowedToolNames?.size === 0),
  });
  // For a run without a tool selector the resolver knows the local tools only.
  // Its result withholds local skill tools when the skill manifest is empty; it
  // is not a selector, so it must not remove every remote tool as well.
  const allowedToolNames = normalizedAllowedToolNames === null ? null : localAllowedToolNames;
  const withholdsSkillTools = input.taskContext.availableSkillIds?.length === 0;
  const postFormInputLocalTools = filterPostFormInputLocalTools(
    authorizedLocalTools,
    input.taskContext,
  );
  const selectedLocalTools = filterHostedChatRuntimeLocalTools({
    tools: postFormInputLocalTools,
    allowedToolNames: localAllowedToolNames,
    sourceProviderToolNames: input.sourceProviderToolNames,
  });
  const sourceProviderToolNames = createPrivateSet(input.sourceProviderToolNames ?? []);
  const allowedProviderToolNames = normalizeHostedRuntimeAllowedToolNames(
    input.allowedProviderToolNames,
  );
  const providerNativeToolNames = input.providerNativeToolNames ??
    getProviderNativeToolNames({ model: input.taskContext.model });
  const sortedLocalToolEntries = filterValues(
    ownEntries(selectedLocalTools),
    (entry) => isToolAllowedBySourcePolicy(entry[0], input.sourceIntegrationPolicy, entry[1]),
  );
  if (
    input.closedToolSelector !== true &&
    !hasOwn(selectedLocalTools, "web_fetch") &&
    shouldIncludeHostedWebFetchFallback({
      localTools: postFormInputLocalTools,
      sourceProviderToolNames,
      allowedToolNames,
      allowedProviderToolNames,
    }) && isIntegrationToolAllowedBySourcePolicy("web_fetch", input.sourceIntegrationPolicy)
  ) {
    const hostedWebFetchTool = postFormInputLocalTools.web_fetch;
    if (hostedWebFetchTool !== undefined) {
      defineOwnDataProperty(
        sortedLocalToolEntries,
        sortedLocalToolEntries.length,
        ["web_fetch", hostedWebFetchTool],
        { enumerable: true, configurable: true, writable: true },
      );
    }
  }
  const sortedLocalTools = canonicalPlatformHostTools(recordFromEntries(
    sortValues(sortedLocalToolEntries, (left, right) => compareStrings(left[0], right[0])),
  ));
  const localHostTools = input.traceLocalTools
    ? traceHostTools(sortedLocalTools, input.traceLocalTools)
    : sortedLocalTools;
  const createRemoteToolSource = "remoteToolSources" in input
    ? undefined
    : input.createRemoteToolSource ?? createRemoteMCPToolSource;

  const configuredRemoteToolSources = "remoteToolSources" in input
    ? mapValues(input.remoteToolSources, (source) => {
      const sourceAllowedToolNames = allowedToolNamesForSource(source, allowedToolNames);
      const sourceOptions: Parameters<typeof createHostedProjectRemoteToolSource>[0] = {
        source: withoutDeniedRemoteTool(
          wrapRemoteToolSourceWithMcpPolicy(
            source,
            sourceAllowedToolNames === null ? undefined : { allow: [...sourceAllowedToolNames] },
          ),
          deniedToolNames,
          projectToolNames,
          undefined,
          false,
          explicitAllowedToolNames,
        ),
        defaultProjectId: () => activeProjectId(input.taskContext),
        getActiveBranchId: () => activeBranchId(input.taskContext),
        allowedToolNames: sourceAllowedToolNames,
        projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
        prepareToolInput: input.prepareRemoteToolInput,
        shouldRetryWithTool: input.shouldRetryWithRemoteTool,
        onProjectSwitch: input.onStudioProjectSwitch,
        onSteeringMutation: input.onSteeringMutation,
      };
      objectSetPrototypeOf(sourceOptions, null);
      return createHostedProjectRemoteToolSource(sourceOptions);
    })
    : createHostedProjectRemoteToolSources({
      authToken: input.taskContext.authToken,
      apiMcpUrl: input.apiMcpUrl,
      traceRemoteTools: objectHasOwn(input, "traceRemoteTools")
        ? input.traceRemoteTools
        : undefined,
      studioMcpUrl: input.studioMcpUrl,
      studioProjectReferencesResolved: input.studioProjectReferencesResolved === true,
      ...(input.studioTabs ? { studioTabs: input.studioTabs } : {}),
      mcpServers: augmentVeryfrontApiMcpServerPolicy(
        input.mcpServers,
        input.serverResolvedIntegrationToolNames,
      ),
      clientProfile: input.taskContext.clientProfile,
      // Project-scoped sources perform retry calls against their input source.
      // Apply the denial at this inner boundary as well as the returned source
      // so a retry cannot invoke a denied companion tool.
      createRemoteToolSource: (config, server) =>
        withoutDeniedRemoteTool(
          createRemoteToolSource!(config, server),
          deniedToolNames,
          projectToolNames,
          server?.kind === "veryfront-api",
          true,
          explicitAllowedToolNames,
        ),
      defaultProjectId: () => activeProjectId(input.taskContext),
      getProjectId: input.getProjectId ?? (() => activeProjectId(input.taskContext)),
      getActiveBranchId: input.getActiveBranchId ?? (() => activeBranchId(input.taskContext)),
      conversationId: input.conversationId,
      allowedToolNames,
      ...(input.toolDiscoveryContext?.activatedRemoteToolNames !== undefined
        ? { activatedRemoteToolNames: input.toolDiscoveryContext.activatedRemoteToolNames }
        : {}),
      projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
      prepareToolInput: input.prepareRemoteToolInput,
      shouldRetryWithTool: input.shouldRetryWithRemoteTool,
      onSteeringMutation: input.onSteeringMutation,
      onStudioProjectSwitch: input.onStudioProjectSwitch,
    });
  const filteredConfiguredRemoteToolSources = withoutHostBoundRenamedTools(
    withoutDeniedRemoteTools(
      withholdsSkillTools
        ? withoutPlatformSkillTools(configuredRemoteToolSources)
        : configuredRemoteToolSources,
      deniedToolNames,
      projectToolNames,
      explicitAllowedToolNames,
    ),
    sortedLocalTools,
  );
  const knowledgeRemoteToolSources = knowledgeSource === undefined ? [] : withoutDeniedRemoteTools(
    [
      inheritAgentKnowledgeSource(
        knowledgeSource,
        createHostedProjectRemoteToolSource({
          source: wrapRemoteToolSourceWithMcpPolicy(
            knowledgeSource,
            allowedToolNames === null ? undefined : { allow: [...allowedToolNames] },
          ),
          defaultProjectId: () => activeProjectId(input.taskContext),
          getActiveBranchId: () => activeBranchId(input.taskContext),
          allowedToolNames,
          projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
          prepareToolInput: input.prepareRemoteToolInput,
          shouldRetryWithTool: input.shouldRetryWithRemoteTool,
          onProjectSwitch: input.onStudioProjectSwitch,
          onSteeringMutation: input.onSteeringMutation,
        }),
      ),
    ],
    deniedToolNames,
    projectToolNames,
    explicitAllowedToolNames,
  );
  const researchArtifactRemoteToolSource =
    filteredConfiguredRemoteToolSources.find(hasTrustedPlatformSource) ??
      filteredConfiguredRemoteToolSources[0];
  const remoteToolListOptions = {
    sourceIntegrationPolicy: input.sourceIntegrationPolicy,
    projectId: activeProjectId(input.taskContext),
    projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
    context: "remoteToolSources" in input ? signalFields(input.signal) : catalogRunContext,
  };
  const knowledgeRemoteToolNames = await listProjectScopedRemoteToolNames(
    knowledgeRemoteToolSources,
    remoteToolListOptions,
  );
  // List per source, in the same order as one combined listing, so names
  // observed on the trusted platform source can be distinguished.
  const configuredRemoteToolNames: string[] = [];
  const trustedPlatformRemoteToolNames: string[] = [];
  // History is independent of discovery. Keep the executor's brokered read
  // in its original phase and apply the hosted result only after rendering.
  const history =
    "remoteToolSources" in input || input.preloadLatestConversationUserText === false ||
      !input.conversationId
      ? undefined
      : startConversationHistoryRead({
        apiUrl: input.apiUrl,
        authToken: input.taskContext.authToken,
        conversationId: input.conversationId,
      });
  try {
    for (let index = 0; index < filteredConfiguredRemoteToolSources.length; index++) {
      const source = filteredConfiguredRemoteToolSources[index]!;
      const sourceNames = await listProjectScopedRemoteToolNames([source], remoteToolListOptions);
      const trusted = hasTrustedPlatformSource(source);
      for (let nameIndex = 0; nameIndex < sourceNames.length; nameIndex++) {
        const name = sourceNames[nameIndex]!;
        if (!includesValue(configuredRemoteToolNames, name)) {
          configuredRemoteToolNames[configuredRemoteToolNames.length] = name;
        }
        if (trusted && !includesValue(trustedPlatformRemoteToolNames, name)) {
          trustedPlatformRemoteToolNames[trustedPlatformRemoteToolNames.length] = name;
        }
      }
    }
  } catch (error) {
    if (history) {
      history.controller.abort();
      await history.text;
    }
    throw error;
  }
  const latestUserText = history ? await history.text : undefined;
  if (includesValue(knowledgeRemoteToolNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME)) {
    assertNoLocalFrameworkKnowledgeToolShadow({
      knowledgeSource,
      localTools: sortedLocalTools,
    });
  }
  if (
    includesValue(knowledgeRemoteToolNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME) &&
    includesValue(configuredRemoteToolNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME)
  ) {
    throw CONFIG_INVALID.create({
      detail:
        `Remote tool "${FRAMEWORK_KNOWLEDGE_TOOL_NAME}" conflicts with the agent knowledge scope. ` +
        "Rename the remote tool or remove the knowledge selector.",
    });
  }
  const remoteToolSources = [
    ...knowledgeRemoteToolSources,
    ...filteredConfiguredRemoteToolSources,
  ];
  const remoteToolNames = sortValues(
    [...createPrivateSet([...knowledgeRemoteToolNames, ...configuredRemoteToolNames])],
    compareStrings,
  );
  const localProviderToolNames = createPrivateSet(
    filterValues(
      ownKeys(sortedLocalTools),
      (toolName) => includesValue(providerNativeToolNames, toolName),
    ),
  );
  // Explicit denials also bind provider-native tools: a denied name must not
  // reach the model through the provider channel after the host and remote
  // paths filtered it out.
  const deniedProviderToolNames = createPrivateSet(deniedToolNames ?? []);
  const selectedProviderToolNames = filterValues(
    providerNativeToolNames,
    (toolName) =>
      !deniedProviderToolNames.has(toolName) &&
      !localProviderToolNames.has(toolName) &&
      (allowedProviderToolNames
        ? allowedProviderToolNames.has(toolName)
        : allowedToolNames
        ? allowedToolNames.has(toolName)
        : sourceProviderToolNames.has(toolName)),
  );
  const providerToolNames = applySourceIntegrationPolicy(
    selectedProviderToolNames,
    input.sourceIntegrationPolicy,
  );
  // Materialize before validation and provider capping so skipped descriptors
  // cannot advertise capabilities that the runtime cannot execute.
  const localRuntimeTools = createToolsFromHostDefinitions(localHostTools);
  const localToolNames = ownKeys(localRuntimeTools);
  const toolSearchDenied = deniedProviderToolNames.has(TOOL_SEARCH_TOOL_NAME) ||
    deniedProviderToolNames.has("tool_search");
  const requestedToolLoadingMode: RuntimeToolLoadingMode = input.toolLoading ??
    (normalizedAllowedToolNames === null
      ? snapshotBroadToolLoading(input.hostToolPolicy) ?? "deferred"
      : "eager");
  const toolLoadingMode: RuntimeToolLoadingMode = requestedToolLoadingMode !== "eager" &&
      (toolSearchDenied || requestedToolLoadingMode === "proxy" &&
          (deniedProviderToolNames.has(TOOL_CALL_TOOL_NAME) ||
            deniedProviderToolNames.has("tool_call")))
    ? "eager"
    : requestedToolLoadingMode;
  const authorizedToolNames = [
    ...createPrivateSet([...localToolNames, ...providerToolNames, ...remoteToolNames]),
  ];
  sortValues(authorizedToolNames, compareStrings);
  const eagerBootstrapToolNames = toolLoadingMode === "eager"
    ? selectHostedRuntimeBootstrapToolNames({
      toolNames: authorizedToolNames,
      runtimeTools: localRuntimeTools,
      explicitAllowedToolNames: bootstrapAllowedToolNames,
    })
    : [];
  if (toolLoadingMode === "eager") {
    hideUnselectedHostedRuntimeSkillLoaderSchema(localRuntimeTools, eagerBootstrapToolNames);
  }
  const providerVisibleLocalToolNames = filterValues(
    localToolNames,
    (toolName) => !isRuntimeProviderSchemaHiddenTool(localRuntimeTools[toolName]),
  );
  const providerVisibleAuthorizedToolNames = toolLoadingMode !== "eager"
    ? authorizedToolNames
    : sortValues(
      [
        ...createPrivateSet([
          ...providerVisibleLocalToolNames,
          ...providerToolNames,
          ...remoteToolNames,
        ]),
      ],
      compareStrings,
    );
  // Deferred mode sends only bootstrap/search plus explicitly loaded schemas to
  // the model, so the provider schema limit must not truncate its searchable or
  // executable authorization catalog. Eager mode still needs an up-front cap.
  // A startup name stored under either name of a renamed platform tool selects
  // the tool the authorized catalog lists under the other name.
  const isAuthorizedToolName = (name: string) => includesValue(authorizedToolNames, name);
  const configuredBootstrapNames = mapValues(
    snapshotConfiguredToolBootstrapNames(input.bootstrapTools),
    (name) => resolveRenamedPlatformToolName(name, isAuthorizedToolName),
  );
  const configuredOptionalBootstrapNames = mapValues(
    snapshotConfiguredToolBootstrapNames(input.optionalBootstrapTools, "optionalBootstrapTools"),
    (name) => resolveRenamedPlatformToolName(name, isAuthorizedToolName),
  );
  // An agent with a knowledge scope answers from that knowledge, so deferred
  // mode shows its knowledge search from the first step instead of behind
  // tool search. The name comes only from the knowledge source listing, which
  // already applied the allow and deny selectors, and the optional bootstrap
  // path below still requires it to be in the authorized catalog.
  const sharedBootstrapNames = toolLoadingMode !== "eager" &&
      includesValue(knowledgeRemoteToolNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME) &&
      !includesValue(configuredOptionalBootstrapNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME)
    ? [...configuredOptionalBootstrapNames, FRAMEWORK_KNOWLEDGE_TOOL_NAME]
    : configuredOptionalBootstrapNames;
  // Scope preferences follow authored and knowledge tools. An explicit selector
  // owns its startup list even when the author defers that list.
  const optionalBootstrapNames = toolLoadingMode !== "eager" && explicitAllowedToolNames === null
    ? [
      ...sharedBootstrapNames,
      ...mapValues(
        scopedStartupTools(input.hostToolPolicy, input.taskContext),
        (name) => resolveRenamedPlatformToolName(name, isAuthorizedToolName),
      ),
    ]
    : sharedBootstrapNames;
  const availableToolNames = toolLoadingMode !== "eager"
    ? authorizedToolNames
    : selectProviderCompatibleToolNames(providerVisibleAuthorizedToolNames, {
      ...(input.toolSchemaTarget ?? { model: input.taskContext.model }),
      reservedToolSlots: input.reservedToolSlots,
      requiredToolNames: [
        ...configuredBootstrapNames,
        ...eagerBootstrapToolNames,
        ...providerVisibleLocalToolNames,
        // Best-effort startup priorities follow the existing mandatory schemas.
        // Selection only retains names from the authorized provider-visible catalog.
        ...optionalBootstrapNames,
      ],
    });
  const bootstrapToolNames = selectHostedRuntimeBootstrapToolNames({
    toolNames: availableToolNames,
    runtimeTools: localRuntimeTools,
    explicitAllowedToolNames: bootstrapAllowedToolNames,
  });
  if (configuredBootstrapNames.length > 0) {
    for (let index = 0; index < configuredBootstrapNames.length; index++) {
      const name = configuredBootstrapNames[index]!;
      const localTool = localRuntimeTools[name];
      if (
        !includesValue(authorizedToolNames, name) ||
        (localTool !== undefined && isRuntimeProviderSchemaHiddenTool(localTool))
      ) {
        throw CONFIG_INVALID.create({
          detail: "bootstrapTools contains a tool outside the authorized executable catalog",
        });
      }
      if (!includesValue(bootstrapToolNames, name)) {
        bootstrapToolNames[bootstrapToolNames.length] = name;
      }
    }
    sortValues(bootstrapToolNames, compareStrings);
  }
  const discoverySlotCount = toolLoadingMode === "proxy" ? 3 : 2;
  if (optionalBootstrapNames.length > 0) {
    const candidates = [...bootstrapToolNames];
    for (let index = 0; index < optionalBootstrapNames.length; index++) {
      const name = optionalBootstrapNames[index]!;
      const localTool = localRuntimeTools[name];
      if (
        includesValue(availableToolNames, name) &&
        (localTool === undefined || !isRuntimeProviderSchemaHiddenTool(localTool)) &&
        !includesValue(candidates, name)
      ) candidates[candidates.length] = name;
    }
    const selected = selectProviderCompatibleToolNames(candidates, {
      ...(input.toolSchemaTarget ?? { model: input.taskContext.model }),
      requiredToolNames: bootstrapToolNames,
      // Preserve slots for discovery and at least one discovered schema.
      reservedToolSlots: (input.reservedToolSlots ?? 0) +
        (toolLoadingMode !== "eager" && !toolSearchDenied ? discoverySlotCount : 0),
    });
    for (let index = 0; index < selected.length; index++) {
      const name = selected[index]!;
      if (!includesValue(bootstrapToolNames, name)) {
        bootstrapToolNames[bootstrapToolNames.length] = name;
      }
    }
    sortValues(bootstrapToolNames, compareStrings);
  }
  const compatibleToolNames = createPrivateSet(availableToolNames);
  const compatibleLocalRuntimeTools = toolLoadingMode !== "eager"
    ? hideUnselectedHostedRuntimeSkillLoaderSchema(localRuntimeTools, bootstrapToolNames)
    : recordFromEntries(
      filterValues(
        ownEntries(localRuntimeTools),
        (entry) =>
          compatibleToolNames.has(entry[0]) ||
          (isRuntimeProviderSchemaHiddenTool(entry[1]) && hasTrustedHostToolProvenance(entry[1])),
      ),
    );
  const compatibleLocalToolNames = ownKeys(compatibleLocalRuntimeTools);
  const compatibleRemoteToolNames = toolLoadingMode !== "eager"
    ? remoteToolNames
    : filterValues(remoteToolNames, (toolName) => compatibleToolNames.has(toolName));
  const compatibleProviderToolNames = toolLoadingMode !== "eager"
    ? providerToolNames
    : filterValues(providerToolNames, (toolName) => compatibleToolNames.has(toolName));
  const hasDeferredTools = hasHostedRuntimeDeferredTool({
    toolNames: availableToolNames,
    runtimeTools: localRuntimeTools,
    bootstrapToolNames,
  });
  const discoveryToolNames = toolLoadingMode === "proxy"
    ? [TOOL_CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME]
    : [];
  if (toolLoadingMode !== "proxy" && hasDeferredTools && !toolSearchDenied) {
    discoveryToolNames[discoveryToolNames.length] = TOOL_SEARCH_TOOL_NAME;
  }
  const modelVisibleToolNames = toolLoadingMode !== "eager"
    ? sortValues(
      [
        ...bootstrapToolNames,
        ...discoveryToolNames,
      ],
      compareStrings,
    )
    : availableToolNames;

  input.taskContext.availableToolNames = modelVisibleToolNames;
  const modelInstructions = input.renderInstructions?.(modelVisibleToolNames) ??
    input.instructions;
  const instructionsWithToolInventory = withRuntimeToolInventory(
    modelInstructions,
    modelVisibleToolNames,
    [],
    { proxy: toolLoadingMode === "proxy" },
  );
  let preparedInstructions = typeof modelInstructions === "string"
    ? flattenSystemInstructions(instructionsWithToolInventory)
    : instructionsWithToolInventory;

  if ("remoteToolSources" in input) {
    if (input.loadLatestConversationUserText) {
      preparedInstructions = updateDefaultResearchArtifacts({
        taskContext: input.taskContext,
        latestUserText: await observePrivatePromise(
          input.loadLatestConversationUserText(input.signal),
        ),
        system: preparedInstructions,
      });
    }
  } else if (latestUserText !== undefined) {
    preparedInstructions = updateDefaultResearchArtifacts({
      taskContext: input.taskContext,
      latestUserText,
      system: preparedInstructions,
    });
  }

  const systemInstructions = typeof preparedInstructions === "string"
    ? preparedInstructions
    : flattenSystemInstructions(preparedInstructions);
  const systemMessages = typeof preparedInstructions === "string"
    ? undefined
    : preparedInstructions;

  const result: FacadedHostedChatRuntimeToolAssemblyResult = {
    normalizedAllowedToolNames: catalogListedAllowedToolNames(
      normalizedAllowedToolNames,
      authorizedToolNames,
      trustedPlatformRemoteToolNames,
    ),
    authorizedToolNames,
    sourceIntegrationPolicy: input.sourceIntegrationPolicy,
    runtimeTools: compatibleLocalRuntimeTools,
    remoteToolSources,
    ...(researchArtifactRemoteToolSource === undefined ? {} : { researchArtifactRemoteToolSource }),
    localToolNames: compatibleLocalToolNames,
    remoteToolNames,
    trustedPlatformRemoteToolNames,
    providerToolNames: compatibleProviderToolNames,
    availableToolNames,
    modelVisibleToolNames,
    toolLoadingMode,
    ...(input.toolSchemaTarget === undefined ? {} : { toolSchemaTarget: input.toolSchemaTarget }),
    ...(input.reservedToolSlots === undefined
      ? {}
      : { reservedToolSlots: input.reservedToolSlots }),
    compatibleRemoteToolNames,
    systemInstructions,
    ...(systemMessages === undefined ? {} : { systemMessages }),
  };
  if ("remoteToolSources" in input) objectSetPrototypeOf(result, null);
  return result;
}

async function prepareOwnedHostedChatRuntimeToolAssembly<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input: PrepareHostedChatRuntimeToolAssemblyInput<TTraceAttributes>,
  configDerivedSelector: boolean,
  catalogRunContext?: HostedCatalogRunContext,
): Promise<HostedChatRuntimeToolAssemblyResult> {
  const owner = createRemoteToolSourceOwner();
  const createSource = input.createRemoteToolSource ?? createRemoteMCPToolSource;
  try {
    const result = await prepareHostedChatRuntimeToolAssemblyInternal(
      {
        ...input,
        createRemoteToolSource: (config, server) => owner.own(createSource(config, server)),
      },
      configDerivedSelector,
      catalogRunContext,
    );
    result.closeRemoteToolSources = owner.dispose;
    return result;
  } catch (error) {
    return await owner.fail(error);
  }
}

/** Prepare hosted chat runtime tool assembly. */
export function prepareHostedChatRuntimeToolAssembly<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input: PrepareHostedChatRuntimeToolAssemblyInput<TTraceAttributes>,
): Promise<HostedChatRuntimeToolAssemblyResult> {
  return prepareOwnedHostedChatRuntimeToolAssembly(input, false);
}

/** @internal Prepare an assembly whose selector provenance was verified by the hosted runtime. */
export function prepareConfigDerivedHostedChatRuntimeToolAssembly<
  TTraceAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input: PrepareHostedChatRuntimeToolAssemblyInput<TTraceAttributes>,
  catalogRunContext?: HostedCatalogRunContext,
): Promise<HostedChatRuntimeToolAssemblyResult> {
  return prepareOwnedHostedChatRuntimeToolAssembly(
    input,
    input.includeRuntimeEssentialToolsWhenEmpty === true,
    catalogRunContext,
  );
}

/** @internal Use prepared operation facades without constructing credentialed clients. */
export function prepareFacadedHostedChatRuntimeToolAssembly(
  input: PrepareFacadedHostedChatRuntimeToolAssemblyInput,
): Promise<FacadedHostedChatRuntimeToolAssemblyResult> {
  return prepareHostedChatRuntimeToolAssemblyInternal(
    input,
    input.includeRuntimeEssentialToolsWhenEmpty === true,
  );
}
