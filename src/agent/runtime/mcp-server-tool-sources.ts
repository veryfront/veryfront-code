import { inheritConfirmingSource } from "#veryfront/tool/approval-start-gate.ts";
import { getActiveRunEventSinks } from "#veryfront/runtime/run-event-sink-context.ts";
import {
  currentPlatformToolName,
  resolveCalledPlatformToolName,
  withRenamedPlatformToolNames,
} from "#veryfront/tool/platform-tool-renames.ts";
import {
  bindTerminalRunCredentialOwner,
  inheritTerminalRunControl,
} from "./terminal-run-control.ts";
import {
  createLivePlatformMcpSource,
  platformMcpLegacyName,
  withPlatformMcpPolicyAliases,
  withPlatformMcpToolNameAliases,
} from "../platform-mcp-tool-source.ts";
import {
  hasTrustedPlatformSource,
  inheritTrustedPlatformSource,
  markTrustedPlatformSource,
} from "#veryfront/tool/platform-source-provenance.ts";
import {
  concatPrivateArrays,
  filterPrivateArray,
  flatMapPrivateArray,
  forEachPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  inheritRemoteCallPreparation,
  prepareInnerRemoteToolCall,
  registerRemoteCallPreparation,
} from "#veryfront/tool/prepared-remote-call.ts";
import {
  assertPreparedRemoteToolCall,
  withActiveProjectContext,
} from "#veryfront/tool/project-scoped-remote-tools.ts";
import {
  createProjectScopedRemoteToolCatalog,
  createRemoteMCPToolSource,
  isToolVisibleTo,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import type {
  AgentConfig,
  AgentHttpMcpServerConfig,
  AgentMcpServerAuth,
  AgentMcpServerConfig,
  AgentVeryfrontMcpServerConfig,
} from "../types.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import {
  withMcpCallScope,
  withMcpListingScope,
  withMcpServerListingScope,
} from "./mcp-ask-scope.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import {
  getVeryfrontCloudHostBootstrap,
  type VeryfrontCloudBootstrap,
} from "#veryfront/platform/cloud/resolver.ts";
import { createAgentServiceRemoteMcpConfig } from "../service/mcp-server-config.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "../mcp-tool-policy.ts";
import {
  getActiveRuntimeRemoteToolSources,
  isInlineMcpServersBlockedInContext,
} from "./remote-tool-source-context.ts";
import { isHostProjectRun } from "./host-project.ts";
import { getMcpListLimits } from "./listing-limits.ts";
import { runProjectAgentCode } from "./project-console.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  createRemoteMCPToolSourceWithListLimits,
  withPlatformToolSchemaLimit,
} from "#veryfront/tool/remote-mcp.ts";
import { disposeRemoteToolSources } from "#veryfront/tool/remote-tool-source-owner.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import {
  createAgentKnowledgeSource,
  inheritAgentKnowledgeSource,
  isAgentKnowledgeSource,
} from "#veryfront/agent/runtime/knowledge-tools.ts";

export type RuntimeRemoteToolConfig = {
  __vfRemoteToolSources?: RemoteToolSource[];
  __vfAllowedRemoteTools?: string[];
  __vfSourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
  __vfUnavailableOptionalRemoteToolNames?: string[];
  __vfUnavailableOptionalRemoteToolPrefixes?: string[];
  /**
   * The agent's authored `tools`, before a hosted run merges injected tools,
   * drops `false` entries or applies a run allowlist. Default MCP exposure is
   * decided from this selection, never from the run's filtered map.
   */
  __vfAuthoredTools?: AgentConfig["tools"];
  /**
   * Set by a Cloud host when the project blocks inline MCP servers: the run connects to none of the agent's own HTTP
   * `mcpServers`. Veryfront-owned servers stay available.
   */
  __vfInlineMcpServersBlocked?: boolean;
};

/**
 * Whether a run of this config may not connect to the agent's own HTTP `mcpServers`: its host blocked them, or it runs
 * inside a run that did.
 */
export function isInlineMcpServersBlocked(config: AgentConfig): boolean {
  return (config as AgentConfig & RuntimeRemoteToolConfig).__vfInlineMcpServersBlocked === true ||
    isInlineMcpServersBlockedInContext();
}

/** Resolve a public label without ever evaluating a blocked URL resolver. */
function skippedMcpServerName(server: AgentHttpMcpServerConfig): string {
  if (server.id && /^[a-zA-Z0-9_-]{1,128}$/.test(server.id)) return server.id;
  return "MCP server";
}

/**
 * Report policy drops once at the start of each agent execution, without resolving blocked URLs.
 * Like other events on a mandatory sink, persistence must succeed before execution proceeds.
 */
export async function reportBlockedInlineMcpServers(config: AgentConfig): Promise<void> {
  if (!isInlineMcpServersBlocked(config)) return;
  const sinks = getActiveRunEventSinks();
  if (!sinks.mandatory && !sinks.public) return;
  for (const server of config.mcpServers ?? []) {
    if (!isHttpMcpServerConfig(server)) continue;
    const serverName = skippedMcpServerName(server);
    const event = () => ({
      type: "RUNTIME_EVENT_RECORDED" as const,
      runtime: "veryfront",
      kind: "inline_mcp_server_skipped",
      value: { serverName, reason: "registered_servers_only" },
    });
    if (sinks.mandatory) await sinks.mandatory(event());
    if (sinks.public && sinks.public !== sinks.mandatory) await sinks.public(event());
  }
}

/** Canonical source id for the Veryfront API MCP server. */
export const VERYFRONT_API_MCP_SOURCE_ID = "veryfront-platform-mcp";
/** Canonical source id for the Veryfront Studio MCP server. */
export const VERYFRONT_STUDIO_MCP_SOURCE_ID = "studio-mcp";
/** Naming prefix for Studio MCP tools. */
export const VERYFRONT_STUDIO_TOOL_PREFIX = "studio_";
/** Canonical naming prefix for Studio MCP tools. */
export const VERYFRONT_CANONICAL_STUDIO_TOOL_PREFIX = "veryfront__studio_";

const runtimeOwnedMcpSources = createPrivateWeakStore<
  readonly RemoteToolSource[],
  readonly RemoteToolSource[]
>();

/** The agent's own external MCP servers and its authored tool selection for one run. */
export interface RuntimeDefaultExposedMcpSelection {
  /** Sources built from the agent's own third-party `mcpServers` entries. */
  readonly sources: readonly RemoteToolSource[];
  /** `tools: true` selects every tool by other means, so nothing is added by default. */
  readonly selectsEveryTool: boolean;
  /** Names the authored `tools` map selects (`true` or a tool). */
  readonly selectedToolNames: ReadonlySet<string>;
  /** Names the authored `tools` map sets to `false`. */
  readonly deniedToolNames: ReadonlySet<string>;
}

/**
 * Default MCP exposure per run, keyed by the run's source list. An external
 * server whose tools the authored map does not name exposes every tool its
 * `toolPolicy` allows.
 */
const runtimeDefaultExposedMcpSelections = createPrivateWeakStore<
  readonly RemoteToolSource[],
  RuntimeDefaultExposedMcpSelection
>();

/** Return the run's default MCP exposure, if the agent configured external servers. */
export function getRuntimeDefaultExposedMcpSelection(
  sources: readonly RemoteToolSource[] | undefined,
): RuntimeDefaultExposedMcpSelection | undefined {
  return sources === undefined ? undefined : runtimeDefaultExposedMcpSelections.get(sources);
}

function createDefaultExposedMcpSelection(
  sources: readonly RemoteToolSource[],
  authoredTools: AgentConfig["tools"],
): RuntimeDefaultExposedMcpSelection {
  const selectedToolNames = createPrivateSet<string>();
  const deniedToolNames = createPrivateSet<string>();
  if (authoredTools !== null && typeof authoredTools === "object") {
    const names = Object.keys(authoredTools);
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!;
      const entry = authoredTools[name];
      if (entry === false) deniedToolNames.add(name);
      else if (entry !== undefined) selectedToolNames.add(name);
    }
  }
  return {
    sources,
    selectsEveryTool: authoredTools === true,
    selectedToolNames,
    deniedToolNames,
  };
}

/** Release only sources created for this loop; inherited sources belong to their caller. */
export function createRuntimeMcpSourceCleanup(
  sources: readonly RemoteToolSource[] | undefined,
): AsyncDisposable {
  const ownedSources = sources === undefined ? [] : runtimeOwnedMcpSources.get(sources) ?? [];
  return {
    async [Symbol.asyncDispose]() {
      const disposable: RemoteToolSource[] = [];
      for (let index = 0; index < ownedSources.length; index++) {
        if (hasOwn(ownedSources, index)) disposable[disposable.length] = ownedSources[index]!;
      }
      try {
        await disposeRemoteToolSources(disposable);
      } catch {
        // Session termination is best effort and must preserve the run result.
      }
    },
  };
}

const RUNTIME_PROVIDED_BOOLEAN_TOOL_NAMES = new Set(["bash", "invoke_agent"]);
const FRAMEWORK_KNOWLEDGE_TOOL_NAME = "veryfront__search_knowledge";
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
const applyIntrinsic = Reflect.apply;
const stringTrim = String.prototype.trim;
const stringReplace = String.prototype.replace;
const arrayIncludes = Array.prototype.includes;

function trimString(value: string | undefined): string | undefined {
  return value === undefined ? undefined : applyIntrinsic(stringTrim, value, []) as string;
}

function snapshotStringArray(value: unknown): string[] {
  if (!isArray(value)) return [];
  const result: string[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!hasOwn(value, index)) continue;
    const item = value[index];
    if (typeof item === "string") pushPrivateArray(result, item);
  }
  return result;
}

function appendUnique(target: string[], value: string): void {
  if (!applyIntrinsic(arrayIncludes, target, [value])) pushPrivateArray(target, value);
}

export function getRuntimeUnavailableOptionalRemoteTools(
  config: AgentConfig & RuntimeRemoteToolConfig,
  remoteToolSources: readonly RemoteToolSource[] | undefined,
): { names: string[]; prefixes: string[] } {
  const runtimeConfig = config;
  const names = snapshotStringArray(runtimeConfig.__vfUnavailableOptionalRemoteToolNames);
  const prefixes = snapshotStringArray(runtimeConfig.__vfUnavailableOptionalRemoteToolPrefixes);
  const remoteSourceIds = createPrivateSet(
    mapPrivateArray(remoteToolSources ?? [], (source) => source.id),
  );
  for (let index = 0; index < (config.mcpServers?.length ?? 0); index++) {
    const server = config.mcpServers![index];
    if (server?.kind !== "veryfront-studio" || server.required !== false) continue;
    if (remoteSourceIds.has(getFirstPartyMcpSourceId(server))) continue;
    appendUnique(prefixes, VERYFRONT_STUDIO_TOOL_PREFIX);
    appendUnique(prefixes, VERYFRONT_CANONICAL_STUDIO_TOOL_PREFIX);
    forEachPrivateArray(
      withPlatformMcpToolNameAliases(server.toolPolicy?.allow ?? []),
      (toolName) => appendUnique(names, toolName),
    );
  }
  appendBlockedInlineMcpToolSelections(config, names);
  return { names, prefixes };
}

/**
 * A run that dropped the agent's own HTTP MCP servers cannot serve their tools. A `true` selector nothing else serves
 * is then one of those tools: it is skipped like an unavailable optional tool instead of failing the run. Reserved
 * `veryfront__` names keep their own diagnostics.
 */
function appendBlockedInlineMcpToolSelections(config: AgentConfig, names: string[]): void {
  const tools = config.tools;
  if (!tools || tools === true || !isInlineMcpServersBlocked(config)) return;
  if (!(config.mcpServers ?? []).some(isHttpMcpServerConfig)) return;
  for (const [toolName, entry] of Object.entries(tools)) {
    if (entry === true && !isReservedPlatformToolName(toolName)) appendUnique(names, toolName);
  }
}

function stripTrailingSlashes(value: string): string {
  return applyIntrinsic(stringReplace, value, [/(?<!\/)\/+$/, ""]) as string;
}

function hasVisibleRegistryTool(toolName: string, agentId?: string): boolean {
  if (agentId !== undefined) {
    for (const tool of toolRegistry.getAll().values()) {
      if (tool.ownerAgentId === agentId && tool.shortName === toolName) {
        return true;
      }
    }
  }
  const tool = toolRegistry.get(toolName);
  return tool !== undefined && isToolVisibleTo(tool, { agentId });
}

/** Return explicitly selected boolean tools that still need a remote provider. */
export function getRequestedUnresolvedBooleanToolNames(input: {
  tools: AgentConfig["tools"];
  agentId?: string;
  availableToolNames?: readonly string[];
}): string[] {
  if (!input.tools || input.tools === true) {
    return [];
  }

  const availableToolNames = new Set(input.availableToolNames ?? []);
  return Object.entries(input.tools)
    .filter(([toolName, entry]) =>
      entry === true &&
      !hasVisibleRegistryTool(toolName, input.agentId) &&
      !availableToolNames.has(toolName) &&
      !RUNTIME_PROVIDED_BOOLEAN_TOOL_NAMES.has(toolName)
    )
    .map(([toolName]) => toolName)
    .sort(compareStrings);
}

async function resolveValue<T>(
  value: T | ((context?: ToolExecutionContext) => T | Promise<T>),
  context?: ToolExecutionContext,
): Promise<T> {
  return typeof value === "function"
    ? await runProjectAgentCode(() =>
      (value as (context?: ToolExecutionContext) => T | Promise<T>)(context)
    )
    : value;
}

async function resolveHeaders(
  auth: AgentMcpServerAuth | undefined,
  context?: ToolExecutionContext,
): Promise<HeadersInit | undefined> {
  if (!auth) {
    return undefined;
  }

  if (auth.type === "bearer") {
    return { Authorization: `Bearer ${await resolveValue(auth.token, context)}` };
  }

  return await resolveValue(auth.headers, context);
}

function isHttpMcpServerConfig(server: AgentMcpServerConfig): server is AgentHttpMcpServerConfig {
  return "transport" in server;
}

function createMcpServerToolSource(server: AgentHttpMcpServerConfig): RemoteToolSource {
  const limits = getMcpListLimits(server);
  const remote = createRemoteMCPToolSourceWithListLimits({
    id: server.id,
    endpoint: (context) => resolveValue(server.transport.url, context),
    headers: (context) => resolveHeaders(server.auth, context),
  }, limits);
  // A project worker gives the URL and the credential of one request together.
  const source: RemoteToolSource = limits === undefined ? remote : {
    ...remote,
    listTools: (context) => withMcpServerListingScope(() => remote.listTools(context)),
    executeTool: (name, args, context) =>
      withMcpCallScope(() => remote.executeTool(name, args, context)),
  };

  return wrapRemoteToolSourceWithMcpPolicy(source, server.toolPolicy, {
    deniedDetail: (toolName) => `Tool "${toolName}" is not allowed for MCP server "${server.id}"`,
  });
}

function createMcpToolPolicySource(
  source: RemoteToolSource,
  policy: AgentMcpServerConfig["toolPolicy"],
): RemoteToolSource {
  return inheritAgentKnowledgeSource(
    source,
    wrapRemoteToolSourceWithMcpPolicy(source, policy, {
      deniedDetail: (toolName, sourceId) =>
        `Tool "${toolName}" is not allowed for MCP server "${sourceId}"`,
    }),
  );
}

/** Carry an explicit remote-tool ceiling into nested execution. */

/**
 * Sources the runtime built itself from the host bootstrap identity, tracked
 * by object identity through the wrappers below. A locally invoked child may
 * re-derive its own bootstrap source past one of these, because the child
 * resolves the same process-global identity; a source injected by a host
 * (request-scoped credentials, another project's binding) is never in this
 * store and keeps exclusive ownership of its id. The private weak store keeps
 * membership checks off mutable prototypes: project code that patches
 * WeakSet.prototype must not be able to launder a host-injected source into
 * bootstrap ownership or break child tool resolution.
 */
const bootstrapIdentityToolSources = createPrivateWeakStore<RemoteToolSource, true>();

export function markBootstrapIdentityRemoteToolSource(source: RemoteToolSource): RemoteToolSource {
  bootstrapIdentityToolSources.set(source, true);
  return source;
}

export function isBootstrapIdentityRemoteToolSource(source: RemoteToolSource): boolean {
  return bootstrapIdentityToolSources.get(source) === true;
}

/**
 * The trusted remote-tool ceiling each constrained source carries, tracked by
 * object identity through the wrappers below. The ceiling belongs to the run,
 * not to one source id: a child that serves a first-party server under any id
 * must stay inside it.
 */
const remoteToolCeilings = createPrivateWeakStore<RemoteToolSource, readonly string[]>();

/**
 * The same ceiling recorded on a run's source list. A run can stamp a ceiling
 * while it has no remote source to carry it; the list it hands to nested
 * execution still holds it, so a child cannot start uncapped from nothing.
 */
const remoteToolSourceListCeilings = createPrivateWeakStore<
  readonly RemoteToolSource[],
  readonly string[]
>();

function withRemoteToolSourceListCeiling<T extends readonly RemoteToolSource[]>(
  sources: T,
  ceiling: readonly string[] | undefined,
): T {
  if (ceiling !== undefined) {
    remoteToolSourceListCeilings.set(sources, ceiling);
  }
  return sources;
}

function inheritRemoteToolCeiling(
  input: RemoteToolSource,
  output: RemoteToolSource,
): RemoteToolSource {
  const ceiling = remoteToolCeilings.get(input);
  if (ceiling !== undefined) {
    remoteToolCeilings.set(output, ceiling);
  }
  return output;
}

function intersectRemoteToolCeilings(
  current: readonly string[] | undefined,
  next: readonly string[],
): readonly string[] {
  if (current === undefined) {
    return filterPrivateArray(next, () => true);
  }
  // The platform's bare and `veryfront__` spellings name one tool, and the
  // ceiling is applied with both spellings, so compare them as one name.
  const allowed = createPrivateSet<string>();
  forEachPrivateArray(current, (name) => allowed.add(platformMcpLegacyName(name)));
  // Both names of a renamed platform tool name one tool as well. Ceilings
  // that agree only through the rename keep the entry in the reserved platform
  // spelling, which no project tool or other server can carry.
  const renamedAllowed = createPrivateSet<string>();
  forEachPrivateArray(
    current,
    (name) => renamedAllowed.add(currentPlatformToolName(platformMcpLegacyName(name))),
  );
  const intersected: string[] = [];
  forEachPrivateArray(next, (name) => {
    const legacyName = platformMcpLegacyName(name);
    if (allowed.has(legacyName)) {
      pushPrivateArray(intersected, name);
    } else if (renamedAllowed.has(currentPlatformToolName(legacyName))) {
      pushPrivateArray(intersected, `veryfront__${legacyName}`);
    }
  });
  return intersected;
}

function intersectOptionalRemoteToolCeilings(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined,
): readonly string[] | undefined {
  return second === undefined ? first : intersectRemoteToolCeilings(first, second);
}

/** Return the narrowest ceiling the list or any of its sources carries, if one does. */
function getRemoteToolSourcesCeiling(
  sources: readonly RemoteToolSource[],
): readonly string[] | undefined {
  const listCeiling = remoteToolSourceListCeilings.get(sources);
  let ceiling: readonly string[] | undefined = listCeiling === undefined
    ? undefined
    : intersectRemoteToolCeilings(undefined, listCeiling);
  for (let index = 0; index < sources.length; index++) {
    if (!hasOwn(sources, index)) continue;
    const source = sources[index];
    if (source === undefined) continue;
    const sourceCeiling = remoteToolCeilings.get(source);
    if (sourceCeiling !== undefined) {
      ceiling = intersectRemoteToolCeilings(ceiling, sourceCeiling);
    }
  }
  return ceiling;
}

function applyRemoteToolCeiling(
  source: RemoteToolSource,
  ceiling: readonly string[] | undefined,
): RemoteToolSource {
  if (ceiling === undefined) return source;
  const policy = { allow: filterPrivateArray(ceiling, () => true) };
  // Deliberately no bootstrap-provenance propagation: the result reads as
  // owned, so a deeper child cannot rebuild the source past the ceiling.
  const constrained = createMcpToolPolicySource(
    source,
    hasTrustedPlatformSource(source) ? withPlatformMcpPolicyAliases(policy) : policy,
  );
  remoteToolCeilings.set(
    constrained,
    intersectRemoteToolCeilings(remoteToolCeilings.get(source), ceiling),
  );
  return constrained;
}

const delegatedPlatformSources = createPrivateWeakStore<RemoteToolSource, true>();

export function isDelegatedPlatformSource(source: RemoteToolSource): boolean {
  return delegatedPlatformSources.get(source) === true;
}

/** Replace the coordinator's API binding, retaining the run's remote tool ceiling. */
export function delegatedRuntimeRemoteToolSources(source: RemoteToolSource): RemoteToolSource[] {
  const active = getActiveRuntimeRemoteToolSources() ?? [];
  const ceiling = getRemoteToolSourcesCeiling(active);
  const sources = filterPrivateArray(active, (entry) => entry.id !== source.id);
  const child = applyRemoteToolCeiling(source, ceiling);
  delegatedPlatformSources.set(child, true);
  pushPrivateArray(sources, child);
  return withRemoteToolSourceListCeiling(sources, ceiling);
}

function propagateBootstrapIdentity(
  input: RemoteToolSource,
  output: RemoteToolSource,
): RemoteToolSource {
  if (isDelegatedPlatformSource(input)) delegatedPlatformSources.set(output, true);
  return inheritRemoteToolCeiling(
    input,
    inheritTrustedPlatformSource(
      input,
      isBootstrapIdentityRemoteToolSource(input)
        ? markBootstrapIdentityRemoteToolSource(output)
        : output,
    ),
  );
}

export function constrainRuntimeRemoteToolSources(
  sources: RemoteToolSource[] | undefined,
  allowedToolNames: string[] | undefined,
  child?: { sourceLimit?: readonly string[]; allowlist?: readonly string[] },
): RemoteToolSource[] | undefined {
  if (allowedToolNames === undefined) {
    return sources;
  }

  const allow = [...createPrivateSet(allowedToolNames)];
  const policy = { allow };
  // On the trusted platform catalog a ceiling entry for either name of a
  // renamed tool covers that one tool.
  const platformPolicy = { allow: withRenamedPlatformToolNames(allow) };
  const sourcesToConstrain = sources ?? getActiveRuntimeRemoteToolSources() ?? [];
  // Keep the coordinator's policy on every inherited source. A separately
  // admitted child gets its own API binding, so only actual run restrictions
  // follow it there. Forks and other callers retain the full filter as a cap.
  const ceiling = child
    ? intersectOptionalRemoteToolCeilings(child.sourceLimit, child.allowlist)
    : allow;
  // Do not propagate bootstrap identity through this wrapper. A nested agent
  // cannot recreate an owned source to get around its policy. Record the cap
  // on the list too, even when there are no sources to inherit.
  return withRemoteToolSourceListCeiling(
    mapPrivateArray(sourcesToConstrain, (source) => {
      const constrained = createMcpToolPolicySource(
        source,
        hasTrustedPlatformSource(source) ? platformPolicy : policy,
      );
      const inherited = intersectOptionalRemoteToolCeilings(
        remoteToolCeilings.get(source),
        ceiling,
      );
      if (inherited !== undefined) remoteToolCeilings.set(constrained, inherited);
      return constrained;
    }),
    intersectOptionalRemoteToolCeilings(getRemoteToolSourcesCeiling(sourcesToConstrain), ceiling),
  );
}

const REMOTE_TOOL_CREDENTIAL_CONTEXT_KEYS = [
  "authToken",
  "runId",
  "runIdBindsToolAuthorization",
  "agentId",
] as const;

function withBoundRemoteToolContext(
  context: ToolExecutionContext | undefined,
  boundContext: ToolExecutionContext,
  keys: readonly (typeof REMOTE_TOOL_CREDENTIAL_CONTEXT_KEYS)[number][],
): ToolExecutionContext {
  const mergedContext = inheritTerminalRunControl(context, { ...context });
  for (const key of keys) {
    if (key === "runIdBindsToolAuthorization") {
      if (boundContext.runId === undefined) continue;
      if (boundContext.runIdBindsToolAuthorization !== undefined) {
        mergedContext.runIdBindsToolAuthorization = boundContext.runIdBindsToolAuthorization;
      } else {
        delete mergedContext.runIdBindsToolAuthorization;
      }
      continue;
    }
    if (boundContext[key] !== undefined) {
      (mergedContext as Record<string, unknown>)[key] = boundContext[key];
    }
  }
  return bindTerminalRunCredentialOwner(mergedContext, boundContext);
}

/**
 * Keep inherited remote sources attached to the credential owner that
 * introduced them while preserving nested call-local context.
 *
 * Remote authorization and nested runtime telemetry are intentionally
 * separate: the remote call is attributed to the run-scoped credential
 * owner, while the delegate continues to emit its own child-run lifecycle
 * and tool-call events.
 */
export function bindRuntimeRemoteToolSourcesToCredentialOwner(
  sources: RemoteToolSource[] | undefined,
  context: ToolExecutionContext,
): RemoteToolSource[] | undefined {
  if (sources === undefined) {
    return undefined;
  }

  return withRemoteToolSourceListCeiling(
    mapPrivateArray(sources, (source) => bindRemoteToolSourceToCredentialOwner(source, context)),
    remoteToolSourceListCeilings.get(sources),
  );
}

function bindRemoteToolSourceToCredentialOwner(
  source: RemoteToolSource,
  context: ToolExecutionContext,
): RemoteToolSource {
  const bindContext = (nestedContext: ToolExecutionContext | undefined) =>
    withBoundRemoteToolContext(nestedContext, context, REMOTE_TOOL_CREDENTIAL_CONTEXT_KEYS);
  const bound = propagateBootstrapIdentity(source, {
    id: source.id,
    listTools: (nestedContext) =>
      source.listTools(withBoundRemoteToolContext(nestedContext, context, ["authToken"])),
    executeTool: (toolName, args, nestedContext) =>
      source.executeTool(toolName, args, bindContext(nestedContext)),
  });
  inheritRemoteCallPreparation(source, bound, { bind: bindContext });
  return inheritConfirmingSource(source, bound);
}

export type RuntimeMcpServerToolSourceDependencies = {
  createRemoteToolSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  getVeryfrontBootstrap?: () => VeryfrontCloudBootstrap;
};

function withServerProject(
  context: ToolExecutionContext | undefined,
  projectId: string,
): ToolExecutionContext {
  return inheritTerminalRunControl(context, { ...context, projectId });
}

function withoutProjectReference(args: unknown): Record<string, unknown> {
  if (typeof args !== "object" || args === null || isArray(args)) {
    return {};
  }
  const { project_reference: _untrustedProjectReference, ...toolInput } = args as Record<
    string,
    unknown
  >;
  return toolInput;
}

/** Bind a remote tool source to one server-selected project identity. */
export function bindRemoteToolSourceToProject(
  source: RemoteToolSource,
  projectId: string,
): RemoteToolSource {
  const catalog = createProjectScopedRemoteToolCatalog({
    source,
    defaultProjectId: projectId,
  });

  const prepareExecution = async (
    calledToolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
  ) => {
    const toolName = currentPlatformToolName(calledToolName) === calledToolName
      ? calledToolName
      : await resolveCalledPlatformToolName(
        calledToolName,
        hasTrustedPlatformSource(source),
        () => catalog.listTools(withServerProject(context, projectId)),
      );
    const execution = await catalog.prepareExecution({
      toolName,
      toolInput: withoutProjectReference(args),
      context: withServerProject(context, projectId),
    });
    return { toolName, execution };
  };

  const bound: RemoteToolSource = inheritTrustedPlatformSource(source, {
    id: source.id,
    ...(source.dispose
      ? {
        dispose: (context?: ToolExecutionContext) =>
          source.dispose!(context ? withServerProject(context, projectId) : undefined),
      }
      : {}),
    listTools: (context) => catalog.listTools(withServerProject(context, projectId)),
    async executeTool(calledToolName, args, context) {
      const { toolName, execution } = await prepareExecution(calledToolName, args, context);
      return await source.executeTool(
        toolName,
        execution.toolInput,
        execution.executeContext,
      );
    },
  });
  registerRemoteCallPreparation(bound, async (calledToolName, args, context) => {
    const { toolName, execution } = await prepareExecution(calledToolName, args, context);
    const { activeProjectId } = execution;
    const inner = await prepareInnerRemoteToolCall(
      source,
      toolName,
      execution.toolInput,
      execution.executeContext,
    );
    return {
      ...inner,
      execute: async (current) => {
        const boundContext = withServerProject(current, projectId);
        await assertPreparedRemoteToolCall(
          catalog,
          { toolName, activeProjectId },
          boundContext,
          projectId,
        );
        return await inner.execute(withActiveProjectContext(boundContext, activeProjectId));
      },
    };
  });
  return inheritConfirmingSource(source, bound);
}

function createVeryfrontApiMcpServerToolSource(
  server: AgentVeryfrontMcpServerConfig,
  dependencies: RuntimeMcpServerToolSourceDependencies,
  requireIdentity: boolean,
): RemoteToolSource | undefined {
  const bootstrap = (dependencies.getVeryfrontBootstrap ?? getVeryfrontCloudHostBootstrap)();
  const authToken = trimString(bootstrap.apiToken);
  const projectId = trimString(bootstrap.projectSlug);
  if (!authToken || !projectId) {
    if (!requireIdentity) {
      return undefined;
    }
    // Plain conditionals: project code can replace Array.prototype methods.
    const missing = !authToken && !projectId
      ? "a server-side API token and VERYFRONT_PROJECT_SLUG"
      : !authToken
      ? "a server-side API token"
      : "server-side VERYFRONT_PROJECT_SLUG";
    throw CONFIG_INVALID.create({
      detail: `Veryfront API MCP is missing ${missing} ` +
        "(token: VERYFRONT_API_KEY, VERYFRONT_API_TOKEN, VERYFRONT_API_TOKEN_FILE or veryfront login).",
    });
  }
  if (!isHostProjectRun(projectId)) {
    if (!requireIdentity) return undefined;
    throw CONFIG_INVALID.create({
      detail: "Veryfront API MCP on this server is set up for another project than the run's.",
    });
  }

  const remoteConfig = createAgentServiceRemoteMcpConfig({
    server,
    authToken,
    apiMcpUrl: `${stripTrailingSlashes(bootstrap.apiBaseUrl)}/mcp`,
    // Bootstrap identity is a slug, while hosted admission pins the canonical UUID.
    // Use the owning API endpoint; the catalog below still binds the project.
    defaultSourceId: VERYFRONT_API_MCP_SOURCE_ID,
  });
  if (!remoteConfig) {
    throw CONFIG_INVALID.create({
      detail: "Veryfront API MCP configuration could not be resolved.",
    });
  }
  const configuredHeaders = remoteConfig.headers;
  const createSource = dependencies.createRemoteToolSource ?? createRemoteMCPToolSource;
  const source = createSource({
    ...withPlatformToolSchemaLimit(remoteConfig),
    // Direct application routes use the server bootstrap identity. Request
    // payloads must not replace the MCP credential through tool context.
    ...(configuredHeaders
      ? {
        headers: typeof configuredHeaders === "function"
          ? () => configuredHeaders()
          : configuredHeaders,
      }
      : {}),
  });
  const policySource = createLivePlatformMcpSource(
    createMcpToolPolicySource(source, withPlatformMcpPolicyAliases(server.toolPolicy)),
  );
  return markTrustedPlatformSource(markBootstrapIdentityRemoteToolSource(
    bindRemoteToolSourceToProject(policySource, projectId),
  ));
}

function requiresInjectedStudioMcpServerToolSource(server: AgentVeryfrontMcpServerConfig): never {
  throw CONFIG_INVALID.create({
    detail:
      `Veryfront Studio MCP server "${
        server.id ?? VERYFRONT_STUDIO_MCP_SOURCE_ID
      }" requires a trusted host-injected control-plane source. ` +
      'Use the hosted/control-plane runtime or inject the Studio MCP remote tool source before declaring { kind: "veryfront-studio" }.',
  });
}

function getFirstPartyMcpSourceId(server: AgentVeryfrontMcpServerConfig): string {
  return server.id ??
    (server.kind === "veryfront-api"
      ? VERYFRONT_API_MCP_SOURCE_ID
      : VERYFRONT_STUDIO_MCP_SOURCE_ID);
}

async function assertNoRemoteToolNameCollision(input: {
  sources: readonly RemoteToolSource[];
  toolName: string;
  context?: ToolExecutionContext;
}): Promise<void> {
  for (let index = 0; index < input.sources.length; index++) {
    if (!hasOwn(input.sources, index)) continue;
    const source = input.sources[index]!;
    const tools = await source.listTools(input.context);
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex++) {
      if (!hasOwn(tools, toolIndex)) continue;
      if (tools[toolIndex]?.name === input.toolName) {
        throw CONFIG_INVALID.create({
          detail: `Remote tool "${input.toolName}" conflicts with the agent knowledge scope. ` +
            "Rename the remote tool or remove the knowledge selector.",
        });
      }
    }
  }
}

function guardFrameworkKnowledgeSource(
  source: RemoteToolSource,
  siblingSources: readonly RemoteToolSource[],
): RemoteToolSource {
  // Recheck dynamic catalogs at each read: a host can refresh its source or
  // switch project/branch during a run. Caching a prior absence would silently
  // restore first-match shadowing after that change.
  return inheritRemoteToolCeiling(
    source,
    guardFrameworkKnowledgeSourceCatalog(source, siblingSources),
  );
}

function guardFrameworkKnowledgeSourceCatalog(
  source: RemoteToolSource,
  siblingSources: readonly RemoteToolSource[],
): RemoteToolSource {
  const assertNoCollision = (context: ToolExecutionContext | undefined) =>
    withMcpListingScope(() =>
      assertNoRemoteToolNameCollision({
        sources: siblingSources,
        toolName: FRAMEWORK_KNOWLEDGE_TOOL_NAME,
        context,
      })
    );
  const guarded = inheritAgentKnowledgeSource(source, {
    id: source.id,
    async listTools(context) {
      await assertNoCollision(context);
      return await source.listTools(context);
    },
    async executeTool(name, input, context) {
      await assertNoCollision(context);
      return await source.executeTool(name, input, context);
    },
  });
  inheritRemoteCallPreparation(source, guarded, {
    check: (_toolName, context) => assertNoCollision(context),
  });
  return inheritConfirmingSource(source, guarded);
}

/** Return remote tool sources for direct agent runtime config. */
export function getRuntimeRemoteToolSources(
  config: AgentConfig,
  dependencies: RuntimeMcpServerToolSourceDependencies = {},
  agentId = config.id,
): RemoteToolSource[] | undefined {
  const runtimeConfig = config as AgentConfig & RuntimeRemoteToolConfig;
  const configuredInjectedSources = hasOwn(runtimeConfig, "__vfRemoteToolSources")
    ? runtimeConfig.__vfRemoteToolSources ?? []
    : undefined;
  const hasExplicitMcpServers = config.mcpServers !== undefined;
  const implicitToolNames = hasExplicitMcpServers
    ? []
    : getRequestedUnresolvedBooleanToolNames({ tools: config.tools, agentId });
  const activeSources = getActiveRuntimeRemoteToolSources() ?? [];
  const inheritedSources = hasExplicitMcpServers || implicitToolNames.length > 0
    ? activeSources
    : [];
  const injectedSources = configuredInjectedSources ?? inheritedSources;
  const inlineMcpServersBlocked = isInlineMcpServersBlocked(config);
  const configuredServers: AgentMcpServerConfig[] = config.mcpServers ??
    (implicitToolNames.length > 0 && configuredInjectedSources === undefined
      ? [{ kind: "veryfront-api", toolPolicy: { allow: implicitToolNames } }]
      : []);
  const configuredFirstPartyServersBySourceId = createPrivateMap<
    string,
    AgentVeryfrontMcpServerConfig
  >();
  for (let index = 0; index < configuredServers.length; index++) {
    const server = configuredServers[index]!;
    if (!isHttpMcpServerConfig(server)) {
      configuredFirstPartyServersBySourceId.set(getFirstPartyMcpSourceId(server), server);
    }
  }
  const selectedInjectedSources = hasExplicitMcpServers
    ? filterPrivateArray(
      injectedSources,
      (source) => configuredFirstPartyServersBySourceId.has(source.id),
    )
    : injectedSources;
  // Ambient inheritance carries the invoking runtime's sources, already
  // policy-limited to the INVOKER's tool set. A child agent whose own config
  // names first-party tools may re-derive its own source past that boundary
  // ONLY when every ambient source with that id was itself built from the
  // process-global bootstrap identity: the child then resolves the same
  // credential domain it would resolve with no parent active. A source a
  // host injected (explicitly via __vfRemoteToolSources, or ambiently with
  // request-scoped credentials) is never replaced — it keeps exclusive
  // ownership of its id, and the child stays inside the host's boundary.
  const selfServedFirstPartyIds = createPrivateSet<string>();
  // A trusted ceiling on any injected source, or on the active list, bounds
  // the whole run, whatever id the child gives its own first-party server. The
  // active list counts even when this agent inherits none of its sources: a
  // list returned below replaces it for deeper agents.
  const injectedCeiling = intersectOptionalRemoteToolCeilings(
    getRemoteToolSourcesCeiling(injectedSources),
    getRemoteToolSourcesCeiling(activeSources),
  );
  const defaultExposedSources: RemoteToolSource[] = [];
  const configuredSources = flatMapPrivateArray(configuredServers, (server) => {
    if (isHttpMcpServerConfig(server)) {
      // Dropped before a source exists, so a blocked run never connects to the server.
      if (inlineMcpServersBlocked) return [];
      const source = createMcpServerToolSource(server);
      pushPrivateArray(defaultExposedSources, source);
      return [source];
    }
    if (server.kind === "veryfront-api") {
      const sourceId = getFirstPartyMcpSourceId(server);
      const sameIdSources = filterPrivateArray(
        injectedSources,
        (source) => source.id === sourceId,
      );
      const hostOwnsSourceId = configuredInjectedSources !== undefined
        ? sameIdSources.length > 0
        : somePrivateArray(
          sameIdSources,
          (source) => !isBootstrapIdentityRemoteToolSource(source),
        );
      if (hostOwnsSourceId) {
        return [];
      }
      const source = createVeryfrontApiMcpServerToolSource(
        server,
        dependencies,
        // With an ambient same-id source present, fall back to it instead of
        // failing when no bootstrap identity can be resolved.
        hasExplicitMcpServers && sameIdSources.length === 0,
      );
      if (!source) {
        return [];
      }
      selfServedFirstPartyIds.add(sourceId);
      return [applyRemoteToolCeiling(source, injectedCeiling)];
    }
    if (server.kind === "veryfront-studio") {
      if (
        somePrivateArray(
          injectedSources,
          (source) => source.id === getFirstPartyMcpSourceId(server),
        )
      ) {
        return [];
      }
      if (server.required === false) return [];
      requiresInjectedStudioMcpServerToolSource(server);
    }
    return [];
  });
  // A host-owned id must resolve exclusively to the host's source: tool
  // execution takes the first source that serves a name, so a bootstrap-owned
  // sibling sharing the id would bypass the host credential boundary.
  const hostOwnedInjectedIds = createPrivateSet<string>();
  for (let index = 0; index < selectedInjectedSources.length; index++) {
    // Own indexes only: a sparse ambient array must not read a source off a
    // patched Array.prototype, which would mark a real bootstrap-owned id as
    // host-owned and strip the child's remote tools.
    if (!hasOwn(selectedInjectedSources, index)) continue;
    const source = selectedInjectedSources[index];
    if (source !== undefined && !isBootstrapIdentityRemoteToolSource(source)) {
      hostOwnedInjectedIds.add(source.id);
    }
  }
  const policyWrappedInjectedSources = mapPrivateArray(
    filterPrivateArray(
      selectedInjectedSources,
      (source) =>
        !selfServedFirstPartyIds.has(source.id) &&
        !(isBootstrapIdentityRemoteToolSource(source) && hostOwnedInjectedIds.has(source.id)),
    ),
    (source) => {
      const server = configuredFirstPartyServersBySourceId.get(source.id);
      const policy = server?.toolPolicy ??
        (implicitToolNames.length > 0 ? { allow: implicitToolNames } : undefined);
      // A retained source keeps its provenance: a deeper child must still be
      // able to re-derive its own bootstrap source past an inherited alias
      // this level only policy-narrowed.
      // Trusted platform sources get the same live canonical catalog as a
      // configured platform server, so legacy-only listings still expose
      // `veryfront__*` names.
      return inheritAgentKnowledgeSource(
        source,
        propagateBootstrapIdentity(
          source,
          hasTrustedPlatformSource(source)
            ? createLivePlatformMcpSource(
              createMcpToolPolicySource(source, withPlatformMcpPolicyAliases(policy)),
            )
            : createMcpToolPolicySource(source, policy),
        ),
      );
    },
  );
  const policyWrappedInjectedKnowledgeSources = filterPrivateArray(
    policyWrappedInjectedSources,
    isAgentKnowledgeSource,
  );
  const nonKnowledgeSources = concatPrivateArrays(
    filterPrivateArray(policyWrappedInjectedSources, (source) => !isAgentKnowledgeSource(source)),
    configuredSources,
  );
  const localKnowledgeSource = policyWrappedInjectedKnowledgeSources.length > 0
    ? undefined
    : createAgentKnowledgeSource(config, agentId);
  const selectedKnowledgeSources = localKnowledgeSource === undefined
    ? policyWrappedInjectedKnowledgeSources
    : [localKnowledgeSource];
  const guardedKnowledgeSources = mapPrivateArray(
    selectedKnowledgeSources,
    (source, sourceIndex, sources) =>
      guardFrameworkKnowledgeSource(
        source,
        concatPrivateArrays(
          nonKnowledgeSources,
          filterPrivateArray(sources, (_sibling, siblingIndex) => siblingIndex !== sourceIndex),
        ),
      ),
  );
  const remoteToolSources = concatPrivateArrays(guardedKnowledgeSources, nonKnowledgeSources);

  if (remoteToolSources.length > 0) {
    runtimeOwnedMcpSources.set(remoteToolSources, configuredSources);
    if (defaultExposedSources.length > 0) {
      runtimeDefaultExposedMcpSelections.set(
        remoteToolSources,
        createDefaultExposedMcpSelection(
          defaultExposedSources,
          hasOwn(runtimeConfig, "__vfAuthoredTools")
            ? runtimeConfig.__vfAuthoredTools
            : config.tools,
        ),
      );
    }
    return withRemoteToolSourceListCeiling(remoteToolSources, injectedCeiling);
  }

  // An undefined result keeps the invoker's list, and with it the ceiling, active.
  return configuredInjectedSources !== undefined || hasExplicitMcpServers
    ? withRemoteToolSourceListCeiling([], injectedCeiling)
    : undefined;
}
