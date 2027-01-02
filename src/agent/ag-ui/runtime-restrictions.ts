import {
  isRenamedPlatformToolSwitchedOff,
  renamedPlatformToolNameCounterpart,
  renamedPlatformToolSpellings,
  withRenamedPlatformToolNames,
} from "#veryfront/tool/platform-tool-renames.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import type {
  AgentConfig,
  AgentMcpServerConfig,
  AgentMcpToolPolicy,
} from "#veryfront/agent/types.ts";
import { isToolVisibleTo } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import { AGENT_DELEGATE_TOOL_PREFIX } from "#veryfront/agent/runtime/agent-delegation-names.ts";
import {
  buildAgentDelegateTools,
  INVOKE_AGENT_TOOL_ID,
} from "#veryfront/agent/runtime/agent-delegation.ts";
import {
  resolveConfiguredAgentModel,
  resolveRuntimeModel,
} from "#veryfront/agent/runtime/model-resolution.ts";
import { isVeryfrontCloudEnabled } from "#veryfront/platform/cloud/resolver.ts";
import { DEFAULT_MAX_STEPS } from "#veryfront/agent/runtime/constants.ts";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import { keepMcpListLimits } from "#veryfront/agent/runtime/listing-limits.ts";
import type { RuntimeRemoteToolConfig } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { getProviderNativeToolNames } from "#veryfront/agent/runtime/provider-native-tool-inventory.ts";
import {
  resolveRuntimeToolLoading,
  type RuntimeToolFilterConfig,
} from "#veryfront/agent/runtime/runtime-tool-config.ts";

const SKILL_LOADER_TOOL_NAMES = [
  "load_skill",
  "load_skill_reference",
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
] as const;

// The full skill infrastructure family the factory injects whenever skills stay
// enabled. Kept as a local literal so this security boundary cannot be widened
// by mutating the public `SKILL_TOOL_IDS` compatibility set.
const SKILL_INFRASTRUCTURE_TOOL_NAMES = [
  "load_skill",
  "load_skill_reference",
  "execute_skill_script",
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
  "veryfront__execute_skill_script",
] as const;

const SKILL_INFRASTRUCTURE_TOOL_NAME_PAIRS = [
  ["load_skill", "veryfront__load_skill"],
  ["load_skill_reference", "veryfront__load_skill_reference"],
  ["execute_skill_script", "veryfront__execute_skill_script"],
] as const;

// Reflection intrinsics captured at module evaluation, before any project
// module loaded for a local eval can run in this realm and replace them. The
// intersection below invokes only these captured references plus syntax-level
// operations (index loops, property access, object literals and spreads), so
// replacing globals or prototype methods such as `Object.entries`,
// `Object.fromEntries`, `Set.prototype.has`, `Array.prototype.filter`, or the
// iteration protocol cannot preserve or inject a denied tool.
const ObjectKeys = Object.keys;
const createNullPrototypeObject = Object.create;
const reflectApply = Reflect.apply;
const mapForEach = Map.prototype.forEach;

/** Name allowlist as a null-prototype lookup so `Object.prototype` names never read as allowlisted. */
type ToolNameLookup = Record<string, true>;

function toToolNameLookup(names: readonly string[]): ToolNameLookup {
  const lookup = createNullPrototypeObject(null) as ToolNameLookup;
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (name === undefined) continue;
    lookup[name] = true;
  }
  return lookup;
}

/**
 * A Veryfront API server policy entry for either name of a renamed platform
 * tool covers that one tool. Other servers match their policy names exactly.
 */
function toServerToolNameLookup(
  server: AgentMcpServerConfig,
  names: readonly string[],
): ToolNameLookup {
  return toToolNameLookup(
    "kind" in server && server.kind === "veryfront-api"
      ? withRenamedPlatformToolNames(names)
      : names,
  );
}

/**
 * A boolean reference stored under either name of a renamed platform tool
 * selects that tool. Only a reference in the reserved platform namespace is
 * matched by its other name: a bare reference may be served by a project tool
 * or by another server, so it is matched exactly.
 */
function isAllowedBooleanReference(allowedTools: ToolNameLookup, toolName: string): boolean {
  if (allowedTools[toolName] === true) return true;
  if (!isReservedPlatformToolName(toolName)) return false;
  const renamed = renamedPlatformToolNameCounterpart(toolName);
  return renamed !== undefined && allowedTools[renamed] === true;
}

/**
 * Whether the configuration switches a selected renamed platform tool off
 * under either of its names. Narrowing must not keep such a selection while
 * dropping the entry that switches the tool off. Only an established platform
 * reference is dropped: a reference in the reserved platform namespace, or a
 * trusted host binding. A bare reference may be served by a project tool or
 * by another server, so it is kept and the entries that switch the platform
 * tool off are carried through with it.
 */
function isSwitchedOffRenamedReference(
  tools: Exclude<AgentConfig["tools"], boolean | undefined>,
  toolName: string,
): boolean {
  const configuredTool = tools[toolName];
  const namesPlatformTool = hasTrustedHostToolProvenance(configuredTool) ||
    (configuredTool === true && isReservedPlatformToolName(toolName));
  return namesPlatformTool &&
    isRenamedPlatformToolSwitchedOff(toolName, (name) => tools[name] === false);
}

function filterAllowedNames(
  names: readonly string[],
  allowedTools: ToolNameLookup,
  toolNamePrefix = "",
): string[] {
  const kept: string[] = [];
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (name === undefined) continue;
    if (allowedTools[toolNamePrefix + name] === true) {
      kept[kept.length] = name;
    }
  }
  return kept;
}

function restrictConfiguredMcpServers(
  servers: readonly AgentMcpServerConfig[] | undefined,
  allowedToolNames: readonly string[],
): AgentMcpServerConfig[] {
  if (servers === undefined) return [];
  const restricted: AgentMcpServerConfig[] = [];
  for (let serverIndex = 0; serverIndex < servers.length; serverIndex++) {
    const server = servers[serverIndex];
    if (server === undefined) continue;
    const policy: AgentMcpToolPolicy = { ...(server.toolPolicy ?? {}) };
    const allowedByServer = policy.allow === undefined
      ? undefined
      : toServerToolNameLookup(server, policy.allow);
    const deniedByServer = policy.deny === undefined
      ? undefined
      : toServerToolNameLookup(server, policy.deny);
    const allow: string[] = [];
    for (let toolIndex = 0; toolIndex < allowedToolNames.length; toolIndex++) {
      const toolName = allowedToolNames[toolIndex];
      if (
        toolName !== undefined &&
        toolName !== INVOKE_AGENT_TOOL_ID &&
        (allowedByServer === undefined || allowedByServer[toolName] === true) &&
        deniedByServer?.[toolName] !== true
      ) {
        allow[allow.length] = toolName;
      }
    }
    policy.allow = allow;
    restricted[restricted.length] = keepMcpListLimits(server, { ...server, toolPolicy: policy });
  }
  return restricted;
}

function getConfiguredMcpToolNames(
  servers: readonly AgentMcpServerConfig[] | undefined,
  allowedToolNames: readonly string[],
): ToolNameLookup {
  const configured = createNullPrototypeObject(null) as ToolNameLookup;
  if (servers === undefined) return configured;
  for (let serverIndex = 0; serverIndex < servers.length; serverIndex++) {
    const server = servers[serverIndex];
    if (server === undefined) continue;
    // Every entry here is an explicitly configured source. Its discovered
    // catalog remains a candidate and the run allowlist is stamped into the
    // retained policy below, including policy-free first-party sources.
    const allowedByServer = server.toolPolicy?.allow === undefined
      ? undefined
      : toServerToolNameLookup(server, server.toolPolicy.allow);
    const deniedByServer = server.toolPolicy?.deny === undefined
      ? undefined
      : toServerToolNameLookup(server, server.toolPolicy.deny);
    for (let toolIndex = 0; toolIndex < allowedToolNames.length; toolIndex++) {
      const toolName = allowedToolNames[toolIndex];
      if (
        toolName !== undefined &&
        toolName !== INVOKE_AGENT_TOOL_ID &&
        (allowedByServer === undefined || allowedByServer[toolName] === true) &&
        deniedByServer?.[toolName] !== true
      ) {
        configured[toolName] = true;
      }
    }
  }
  return configured;
}

function hasExplicitToolDenial(
  tools: AgentConfig["tools"],
  toolName: string,
): boolean {
  return tools === false ||
    (tools !== undefined && tools !== true && tools[toolName] === false);
}

function hasConfiguredToolEntry(
  tools: AgentConfig["tools"],
  toolName: string,
): boolean {
  if (tools === undefined || typeof tools === "boolean") return false;
  const names = ObjectKeys(tools);
  for (let index = 0; index < names.length; index++) {
    if (names[index] === toolName) return tools[toolName] !== undefined;
  }
  return false;
}

function hasExplicitSkillInfrastructureDenial(
  tools: AgentConfig["tools"],
  toolName: string,
): boolean {
  if (hasExplicitToolDenial(tools, toolName)) return true;
  for (let index = 0; index < SKILL_INFRASTRUCTURE_TOOL_NAME_PAIRS.length; index++) {
    const pair = SKILL_INFRASTRUCTURE_TOOL_NAME_PAIRS[index];
    if (pair === undefined) continue;
    const [legacyName, canonicalName] = pair;
    if (toolName !== legacyName && toolName !== canonicalName) continue;
    const siblingName = toolName === legacyName ? canonicalName : legacyName;
    if (
      !hasConfiguredToolEntry(tools, toolName) &&
      hasExplicitToolDenial(tools, siblingName)
    ) {
      return true;
    }
  }
  return hasExplicitToolDenial(tools, toolName);
}

function isSkillInfrastructureToolAllowed(
  allowedTools: ToolNameLookup,
  toolName: string,
): boolean {
  if (allowedTools[toolName] === true) return true;
  for (let index = 0; index < SKILL_INFRASTRUCTURE_TOOL_NAME_PAIRS.length; index++) {
    const pair = SKILL_INFRASTRUCTURE_TOOL_NAME_PAIRS[index];
    if (pair === undefined) continue;
    const [legacyName, canonicalName] = pair;
    if (toolName === legacyName) return allowedTools[canonicalName] === true;
    if (toolName === canonicalName) return allowedTools[legacyName] === true;
  }
  return false;
}

/**
 * Ceiling a trusted server caller applies to one AG-UI run.
 *
 * The caller owns these values (a control-plane eval run resolves them before
 * dispatch), so they narrow the agent for that run only. A request body never
 * supplies them directly, and they can never widen the agent's configuration.
 */
export interface AgUiRuntimeRestrictions {
  /** Tool names the run may use. An empty list authorizes no tools at all. */
  allowedTools?: string[];
  /** Upper bound on agent loop steps. It never raises a configured bound. */
  maxSteps?: number;
}

/** Whether a restriction set narrows anything. */
export function hasAgUiRuntimeRestrictions(
  restrictions: AgUiRuntimeRestrictions | undefined,
): restrictions is AgUiRuntimeRestrictions {
  return restrictions !== undefined &&
    (restrictions.allowedTools !== undefined || restrictions.maxSteps !== undefined);
}

function restrictConfiguredTools(
  tools: AgentConfig["tools"],
  allowedToolNames: readonly string[],
  allowedTools: ToolNameLookup,
  providerToolNames: ToolNameLookup,
  visibleLocalTools: ToolNameLookup,
  sourceAgentId: string | undefined,
): AgentConfig["tools"] {
  if (tools === undefined || tools === false) return tools;
  if (tools === true) {
    // `true` authorizes the whole scoped catalog. An explicit allowlist replaces
    // it with registry lookups for exactly the allowlisted names.
    //
    // Provider-native tools stay out of this selector: the runtime resolves
    // every `true` entry against the local and remote tool registries and
    // throws `Unknown tool reference` for a name that only exists as a
    // provider-native definition. Those names travel in `providerTools` alone.
    const selected: Exclude<AgentConfig["tools"], boolean | undefined> = {};
    for (let index = 0; index < allowedToolNames.length; index++) {
      const toolName = allowedToolNames[index];
      if (toolName === undefined) continue;
      if (
        providerToolNames[toolName] !== true &&
        visibleLocalTools[toolName] === true
      ) {
        if (toolName === INVOKE_AGENT_TOOL_ID && visibleLocalTools[toolName] === true) {
          const localTool = resolveVisibleLocalTool(toolName, sourceAgentId);
          if (localTool) selected[toolName] = localTool;
        } else {
          selected[toolName] = true;
        }
      }
    }
    return selected;
  }
  const intersected: Exclude<AgentConfig["tools"], boolean | undefined> = {};
  const configuredToolNames = ObjectKeys(tools);
  for (let index = 0; index < configuredToolNames.length; index++) {
    const toolName = configuredToolNames[index];
    if (toolName === undefined) continue;
    const configuredTool = tools[toolName];
    const canonicalRemoteName = getRemoteToolProvenance(configuredTool);
    if (
      configuredTool !== undefined &&
      !isSwitchedOffRenamedReference(tools, toolName) &&
      (allowedTools[toolName] === true ||
        // A reference that a project tool serves is matched by its exact name only.
        (configuredTool === true && !resolveVisibleLocalTool(toolName, sourceAgentId) &&
          isAllowedBooleanReference(allowedTools, toolName)) ||
        (canonicalRemoteName !== undefined && allowedTools[canonicalRemoteName] === true))
    ) {
      intersected[toolName] = configuredTool;
      carrySwitchedOffRenamedEntries(tools, intersected, toolName);
    }
  }
  return intersected;
}

/**
 * Keep the entries that switch a renamed platform tool off, in the spelling
 * they were written in, next to a kept reference to either name of the tool.
 * A kept bare reference may resolve to the platform tool later, and that
 * resolution must still see the tool switched off. Only `false` entries are
 * copied, so this never enables anything.
 */
function carrySwitchedOffRenamedEntries(
  tools: Exclude<AgentConfig["tools"], boolean | undefined>,
  intersected: Exclude<AgentConfig["tools"], boolean | undefined>,
  toolName: string,
): void {
  const spellings = renamedPlatformToolSpellings(toolName);
  for (let index = 0; index < spellings.length; index++) {
    const spelling = spellings[index];
    if (spelling !== undefined && tools[spelling] === false) intersected[spelling] = false;
  }
}

function getVisibleLocalToolNames(agentId: string | undefined): ToolNameLookup {
  const visible = createNullPrototypeObject(null) as ToolNameLookup;
  const addVisible = (tool: ReturnType<typeof toolRegistry.get>, name: string): void => {
    if (!tool || !isToolVisibleTo(tool, { agentId })) return;
    visible[name] = true;
    if (
      agentId !== undefined && tool.ownerAgentId === agentId &&
      typeof tool.shortName === "string" && tool.shortName.length > 0
    ) {
      visible[tool.shortName] = true;
    }
  };
  reflectApply(mapForEach, toolRegistry.getAll(), [addVisible]);
  return visible;
}

function resolveVisibleLocalTool(name: string, agentId: string | undefined) {
  const exact = toolRegistry.get(name);
  if (exact && isToolVisibleTo(exact, { agentId })) return exact;
  if (agentId === undefined) return undefined;
  let matched: typeof exact;
  reflectApply(mapForEach, toolRegistry.getAll(), [
    (tool: NonNullable<typeof exact>) => {
      if (
        matched === undefined && tool.ownerAgentId === agentId && tool.shortName === name &&
        isToolVisibleTo(tool, { agentId })
      ) matched = tool;
    },
  ]);
  return matched;
}

function getRetainedRemoteToolNames(
  tools: AgentConfig["tools"],
  visibleLocalTools: ToolNameLookup,
  providerToolNames: ToolNameLookup,
): string[] {
  if (tools === undefined || typeof tools === "boolean") return [];
  const names: string[] = [];
  const seen = createNullPrototypeObject(null) as ToolNameLookup;
  const toolNames = ObjectKeys(tools);
  for (let index = 0; index < toolNames.length; index++) {
    const toolName = toolNames[index];
    if (toolName === undefined) continue;
    const canonicalName = getRemoteToolProvenance(tools[toolName]);
    const retainedName = canonicalName ??
      (tools[toolName] === true && visibleLocalTools[toolName] !== true &&
          providerToolNames[toolName] !== true
        ? toolName
        : undefined);
    if (retainedName !== undefined && seen[retainedName] !== true) {
      seen[retainedName] = true;
      names[names.length] = retainedName;
    }
  }
  return names;
}

/**
 * Narrow an agent configuration to a restriction ceiling.
 *
 * Every branch only removes capability: tools, provider tools, and delegates
 * are intersected with the allowlist, and the step bound keeps the lower of
 * the requested value and the configured bound (or the runtime default when
 * the agent configures none).
 */
export function applyAgUiRuntimeRestrictions(
  config: AgentConfig,
  restrictions: AgUiRuntimeRestrictions,
): AgentConfig {
  return applyAgUiRuntimeRestrictionsForModel(config, restrictions);
}

/** @internal Apply a ceiling using the effective request model for provider collisions. */
export function applyAgUiRuntimeRestrictionsForModel(
  config: AgentConfig,
  restrictions: AgUiRuntimeRestrictions,
  modelOverride?: string,
  sourceAgentId: string | undefined = config.id,
): AgentConfig {
  const restricted: AgentConfig = { ...config };

  if (restrictions.maxSteps !== undefined) {
    // An agent that configures no bound still runs at the runtime default, so
    // the ceiling intersects with that effective bound too. A restriction can
    // narrow the default but never raise it.
    const configuredMaxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
    restricted.maxSteps = restrictions.maxSteps < configuredMaxSteps
      ? restrictions.maxSteps
      : configuredMaxSteps;
    // `computeMaxSteps` prefers an enabled edge limit over the top-level
    // bound, so narrow that limit too -- otherwise an edge-enabled agent
    // would run its full edge step budget past the ceiling.
    if (config.edge?.enabled && config.edge.maxSteps !== undefined) {
      restricted.edge = {
        ...config.edge,
        maxSteps: restrictions.maxSteps < config.edge.maxSteps
          ? restrictions.maxSteps
          : config.edge.maxSteps,
      };
    }
  }

  if (restrictions.allowedTools === undefined) {
    return restricted;
  }

  const allowedToolNames = restrictions.allowedTools;
  const allowedTools = toToolNameLookup(allowedToolNames);
  const selectedModel = modelOverride ?? config.model;
  const supportedProviderTools = toToolNameLookup(getProviderNativeToolNames({
    // Classification only: an omitted direct default is not checked against
    // other providers' credentials here; the run reports any mismatch.
    model: selectedModel === undefined && !isVeryfrontCloudEnabled()
      ? resolveConfiguredAgentModel()
      : resolveRuntimeModel(selectedModel),
  }));
  const configuredProviderToolNames = config.providerTools === undefined
    ? []
    : filterAllowedNames(config.providerTools, supportedProviderTools);
  if (config.tools === false) {
    restricted.providerTools = config.providerTools === undefined
      ? undefined
      : filterAllowedNames(configuredProviderToolNames, allowedTools);
    return restricted;
  }
  const providerToolNames = toToolNameLookup(configuredProviderToolNames);
  const visibleLocalTools = getVisibleLocalToolNames(sourceAgentId);
  const configuredMcpTools = config.tools === true
    ? getConfiguredMcpToolNames(config.mcpServers, allowedToolNames)
    : createNullPrototypeObject(null) as ToolNameLookup;
  restricted.tools = restrictConfiguredTools(
    config.tools,
    allowedToolNames,
    allowedTools,
    providerToolNames,
    visibleLocalTools,
    sourceAgentId,
  );
  const frameworkKnowledgeTool = allowedTools.veryfront__search_knowledge === true
    ? createAgentKnowledgeTool(config)
    : undefined;
  if (frameworkKnowledgeTool !== undefined) {
    const tools = restricted.tools === undefined || restricted.tools === true
      ? {}
      : { ...restricted.tools };
    if (
      tools.veryfront__search_knowledge === undefined || tools.veryfront__search_knowledge === true
    ) {
      tools.veryfront__search_knowledge = frameworkKnowledgeTool;
    }
    restricted.tools = tools;
  }
  if (config.tools === true) {
    // Replacing the authored `tools: true` selector with an explicit map would
    // flip `resolveRuntimeToolLoading` from deferred to eager, sending every
    // allowlisted schema on the first provider call instead of exposing
    // `veryfront__tool_search`. Pin the source configuration's resolved mode so the
    // intersection only narrows which tools exist, never how they load.
    (restricted as RuntimeToolFilterConfig).__vfToolLoadingMode =
      resolveRuntimeToolLoading(config).mode;
  }
  restricted.providerTools = config.providerTools === undefined
    ? undefined
    : filterAllowedNames(config.providerTools, allowedTools);
  const restrictedDelegates = config.delegates === undefined
    ? undefined
    : filterAllowedNames(config.delegates, allowedTools, AGENT_DELEGATE_TOOL_PREFIX);
  restricted.delegates = restrictedDelegates;
  if (restrictedDelegates !== undefined && restrictedDelegates.length > 0) {
    const tools = restricted.tools === undefined || restricted.tools === true
      ? {}
      : { ...restricted.tools };
    const delegateTools = buildAgentDelegateTools({
      delegates: restrictedDelegates,
      selfId: sourceAgentId,
    });
    const delegateToolNames = ObjectKeys(delegateTools);
    for (let index = 0; index < delegateToolNames.length; index++) {
      const toolName = delegateToolNames[index];
      const delegateTool = toolName === undefined ? undefined : delegateTools[toolName];
      if (
        toolName !== undefined && delegateTool !== undefined && allowedTools[toolName] === true &&
        tools[toolName] !== false
      ) {
        tools[toolName] = delegateTool;
      }
    }
    restricted.tools = tools;
  }
  // Preserve explicitly configured MCP sources, but stamp the run allowlist
  // into every server policy before the rebuilt agent can connect. The list
  // stays explicitly empty when no source was configured: an absent
  // `mcpServers` makes `getRuntimeRemoteToolSources` treat allowlisted boolean
  // tool references that no local registry resolves as a request for an
  // implicit Veryfront API MCP server, and it lets ambient runtime remote
  // sources be inherited. Injected remote-source fields are cleared for the
  // same reason.
  const remoteToolConfig = restricted as AgentConfig & RuntimeRemoteToolConfig;
  remoteToolConfig.__vfRemoteToolSources = [];
  const retainedRemoteToolNames = getRetainedRemoteToolNames(
    restricted.tools,
    visibleLocalTools,
    providerToolNames,
  );
  const retainedRemoteToolLookup = toToolNameLookup(retainedRemoteToolNames);
  for (let index = 0; index < allowedToolNames.length; index++) {
    const toolName = allowedToolNames[index];
    const configuredTool = typeof config.tools === "boolean" || config.tools === undefined ||
        toolName === undefined
      ? undefined
      : config.tools[toolName];
    const configuredConcreteLocalTool = typeof configuredTool === "object" &&
      configuredTool !== null && getRemoteToolProvenance(configuredTool) === undefined;
    if (
      config.tools === true && toolName !== undefined && configuredMcpTools[toolName] === true &&
      visibleLocalTools[toolName] !== true && providerToolNames[toolName] !== true &&
      !configuredConcreteLocalTool &&
      retainedRemoteToolLookup[toolName] !== true
    ) {
      retainedRemoteToolLookup[toolName] = true;
      retainedRemoteToolNames[retainedRemoteToolNames.length] = toolName;
    }
  }
  restricted.mcpServers = retainedRemoteToolNames.length === 0
    ? []
    : restrictConfiguredMcpServers(config.mcpServers, retainedRemoteToolNames);
  remoteToolConfig.__vfAllowedRemoteTools = retainedRemoteToolNames;
  // Skills reach further instructions and tools through the skill loader, so
  // they stay out unless the loader itself is allowlisted.
  let skillLoaderAllowed = false;
  for (let index = 0; index < SKILL_LOADER_TOOL_NAMES.length; index++) {
    const loaderToolName = SKILL_LOADER_TOOL_NAMES[index];
    if (
      loaderToolName !== undefined &&
      allowedTools[loaderToolName] === true &&
      !hasExplicitSkillInfrastructureDenial(config.tools, loaderToolName)
    ) {
      skillLoaderAllowed = true;
      break;
    }
  }
  if (!skillLoaderAllowed) {
    restricted.skills = false;
    const tools = restricted.tools === undefined || restricted.tools === true
      ? {}
      : { ...restricted.tools };
    for (let index = 0; index < SKILL_INFRASTRUCTURE_TOOL_NAMES.length; index++) {
      const toolName = SKILL_INFRASTRUCTURE_TOOL_NAMES[index];
      if (toolName === undefined) continue;
      delete tools[toolName];
      if (hasExplicitSkillInfrastructureDenial(config.tools, toolName)) {
        tools[toolName] = false;
      }
    }
    restricted.tools = tools;
  } else {
    // With skills enabled, the factory injects the whole skill infrastructure
    // family into the rebuilt agent's tool map unless an entry is explicitly
    // `false`. The intersection above only removes names, so stamp an explicit
    // `false` for every family member outside the allowlist -- otherwise a
    // ceiling naming only `load_skill` would also grant `execute_skill_script`.
    const tools = restricted.tools === undefined || restricted.tools === true
      ? {}
      : { ...restricted.tools };
    for (let index = 0; index < SKILL_INFRASTRUCTURE_TOOL_NAMES.length; index++) {
      const toolName = SKILL_INFRASTRUCTURE_TOOL_NAMES[index];
      if (toolName === undefined) continue;
      if (hasExplicitSkillInfrastructureDenial(config.tools, toolName)) {
        tools[toolName] = false;
      } else if (isSkillInfrastructureToolAllowed(allowedTools, toolName)) {
        tools[toolName] ??= true;
      } else {
        tools[toolName] = false;
      }
    }
    restricted.tools = tools;
  }

  return restricted;
}
