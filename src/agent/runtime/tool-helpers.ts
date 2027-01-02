import { inheritDirectToolIdentity } from "#veryfront/tool/direct-identity.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { readOwnProperty } from "#veryfront/security/own-data-property.ts";
import { remoteMcpHttpStatus } from "#veryfront/tool/remote-mcp.ts";
import {
  catalogApprovalPolicy,
  getCatalogToolDefinition,
} from "#veryfront/integrations/catalog-tool-definition.ts";
import {
  applyRecoveryToolExecutionPolicy,
  assertExecutionOwnership,
} from "#veryfront/runtime/execution-ownership-guard.ts";
import { findSequential } from "./sequential.ts";
import {
  dispatchWithTerminalRunControl,
  executeTerminalRunTool,
  isTerminalRunToolName,
} from "./terminal-run-control.ts";
import { hasTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  type PreparedRemoteToolCall,
  prepareRemoteToolCall,
} from "#veryfront/tool/prepared-remote-call.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import {
  currentPlatformToolName,
  isRenamedPlatformToolSwitchedOff,
  renamedPlatformToolNameCounterpart,
  resolveListedPlatformToolName,
} from "#veryfront/tool/platform-tool-renames.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { isActiveEvalMockTool } from "./eval-mock-tool-scope.ts";
import { markTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import {
  inheritRuntimeProviderSchemaHiddenTool,
  isRuntimeProviderSchemaHiddenTool,
} from "./local-tool.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  getActivePlatformDependencySources,
  getActivePlatformToolDependencies,
} from "#veryfront/agent/service/auth.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  concatPrivateArrays,
  forEachPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
} from "#veryfront/security/private-array.ts";
import { stripLeadingEmptyObjectPlaceholder } from "../streaming/tool-input.ts";
/**
 * Tool Helpers
 *
 * Utilities for tool argument parsing and tool type checking.
 *
 * @module ai/agent/runtime/tool-helpers
 */

import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";

import type { RemoteToolSource, Tool, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import { executeTool, isToolVisibleTo } from "#veryfront/tool";
import {
  assertLocalToolId,
  toolRegistry,
  toolToProviderDefinition,
} from "#veryfront/tool/registry.ts";
import { normalizeToolDisplay } from "#veryfront/tool/display.ts";
import { readSensitiveArguments } from "#veryfront/tool/sensitive-arguments.ts";
import type { ToolDisplay } from "#veryfront/tool/display.ts";
import { refreshFrameworkSkillLoaderAuthority } from "#veryfront/skill/loader-provenance.ts";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import { withRemoteToolCatalogRefresh } from "#veryfront/tool/remote-tool-catalog-refresh.ts";
import { isSkillInfrastructureToolId } from "#veryfront/skill/types.ts";
import { serverLogger } from "#veryfront/utils";
import { isLogLevelEnabled, LogLevel } from "#veryfront/utils/logger/logger.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import {
  confirmToolStart,
  isConfirmingExecute,
  isConfirmingSource,
} from "#veryfront/tool/approval-start-gate.ts";
import {
  combineToolApprovalPolicies,
  coverToolApprovalGate,
  grantToolCallApproval,
  isPerCallToolApprovalPolicy,
  ownToolTitle,
  readSourceToolApproval,
  readToolApprovalMetadata,
  requireToolApproval,
  type ResolvedToolApproval,
  revokeToolCallApproval,
  snapshotToolApprovalArguments,
  throwIfRunCancelled,
  type ToolApprovalGate,
  type ToolApprovalPolicy,
} from "#veryfront/tool/approval.ts";
import {
  type AccountApprovalRule,
  inheritAccountApprovalRules,
  readAccountApprovalRules,
  refuseUnnamedAccountApproval,
} from "#veryfront/tool/account-approval-rules.ts";
import { captureHostInputParser } from "#veryfront/tool/host-tools.ts";
import { provideParsedToolInput, readSelfParsingExecute } from "#veryfront/tool/factory.ts";
import {
  agentToolApprovalPolicy,
  agentToolApprovalReadsDestructive,
  type SnapshotAgentToolApprovalRule,
} from "../tool-approval-rules.ts";
import { createError, PERMISSION_DENIED, toError } from "#veryfront/errors";
import {
  getRemoteIntegrationToolDiscoveryWithEvidence,
  isRemoteIntegrationTool,
  runRemoteIntegrationToolForAgent,
} from "#veryfront/integrations/remote-tools.ts";
import type { RemoteIntegrationToolDiscoveryResult } from "#veryfront/integrations/remote-tools.ts";
import {
  isIntegrationToolAllowedBySourcePolicy,
  parseIntegrationToolIdentity,
  parseRegisteredMcpServerToolName,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";
import {
  accountRulesPolicy,
  HARMLESS,
  platformToolSpellings,
  type ToolHints,
  uncoveredByWrapperApproval,
} from "./account-rules-policy.ts";
import { isFrameworkChildRunTool } from "./agent-delegation.ts";
import { runProjectAgentCode } from "./project-console.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import {
  getRuntimeDefaultExposedMcpSelection,
  isDelegatedPlatformSource,
  type RuntimeDefaultExposedMcpSelection,
} from "./mcp-server-tool-sources.ts";
import { withMcpListingScope } from "./mcp-ask-scope.ts";

const trustedPlatformDefinitions = createPrivateWeakStore<object, true>();
const platformWrapperInvocation = new AsyncLocalStorage<object>();
const InvocationRun = AsyncLocalStorage.prototype.run;
const InvocationGet = AsyncLocalStorage.prototype.getStore;
const DefineProperty = Object.defineProperty;
const GetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const DeleteProperty = Reflect.deleteProperty;

/** The name the trusted platform catalogs list a renamed platform tool under. */
function resolveTrustedCatalogToolName(
  name: string,
  trustedSources: RemoteToolSource[],
  context: ToolExecutionContext | undefined,
): Promise<string> {
  return resolveListedPlatformToolName(
    name,
    async (candidate) =>
      await findSequential(
        trustedSources,
        (source) => sourceHasTool(source, candidate, context),
      ) !== undefined,
  );
}

function definitionNamed(definitions: readonly ToolDefinition[], name: string) {
  for (let index = 0; index < definitions.length; index++) {
    if (intrinsicHasOwn(definitions, index) && definitions[index]?.name === name) {
      return definitions[index]!;
    }
  }
  return undefined;
}

function catalogApprovalRequired(
  name: string,
  schema: ToolDefinition["parameters"] | undefined,
): boolean {
  if (catalogApprovalPolicy(name) === "always") return true;
  if (!schema) {
    throw PERMISSION_DENIED.create({
      detail: `Cannot read the payment approval policy for "${name}". The call did not run.`,
    });
  }
  return intrinsicHasOwn(schema, "x-veryfront-payment-approval") &&
    schema["x-veryfront-payment-approval"] === true;
}

function requireDirectCall(name: string): never {
  throw PERMISSION_DENIED.create({
    detail: `Call "${name}" directly so a person can approve this call.`,
  });
}

/** Runs the call once its start is confirmed. A call that needs no confirmation runs at once. */
function runConfirmed(
  toolName: string,
  approved: boolean,
  context: ToolExecutionContext | undefined,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const starting = confirmToolStart(toolName, approved, context);
  return starting ? chainPrivatePromise(starting, run) : run();
}

/** Runs code of a tool, with what a project's own tool prints written to the project's logs. */
function runToolCode<T>(tool: Tool, toolName: string, fn: () => T): T {
  const isPlatformCode = hasTrustedHostToolProvenance(tool) || isFrameworkChildRunTool(tool) ||
    getRemoteToolProvenance(tool) !== undefined;
  return isPlatformCode ? fn() : runProjectAgentCode(fn, toolName);
}

async function executeLocalWrapper(
  toolName: string,
  localTool: Tool,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  sources: RemoteToolSource[] | undefined,
  sourcePolicy: SourceIntegrationPolicyManifest,
  { policy: rulePolicy, byAccount, accountRules, byCatalog }: RulePolicy = { byAccount: false },
): Promise<unknown> {
  // The agent's rules require approval for this call: ask once, under the rules and the tool's own
  // policy combined, and grant the call so the tool's own gate does not ask again.
  let approved: { policy: ToolApprovalPolicy; input: Record<string, unknown> } | undefined;
  let parsed: { value: unknown; resolved?: ResolvedToolApproval } | undefined;
  let coversSource = false;
  if (rulePolicy !== undefined) {
    const args = snapshotToolApprovalArguments(toolName, input);
    // Input the tool's schema rejects could never run, so nobody is asked to approve it. A `tool()` gets this parse
    // handed over below and does not parse again, so a schema's transforms run once; any other tool gets the input as
    // called.
    const contract = readSelfParsingExecute(localTool.execute);
    const parse = contract?.parse;
    if (parse) parsed = { value: runToolCode(localTool, toolName, () => parse(args)) };
    else captureHostInputParser(localTool.inputSchema)?.(toolName, args);
    let own = intrinsicHasOwn(localTool, "approval") ? localTool.approval : undefined;
    // A tool whose source asks for its own approval (a project tool run in the project's process) asks through this
    // run's gate. Its static policy combines with the rule here and that one approval covers the source's request.
    const sourceApproval = own === undefined ? readSourceToolApproval(localTool) : undefined;
    if (
      sourceApproval && !isPerCallToolApprovalPolicy(sourceApproval) &&
      !(byCatalog && rulePolicy.approvers === undefined)
    ) {
      own = sourceApproval;
      coversSource = true;
    }
    // A tool with an approval function decides first, so the rule combines with the approvers it chose for this call
    // and one request covers both. Its decision is handed to the tool with the parse, so the function runs once.
    const resolveApproval = contract?.resolveApproval;
    if (parsed && resolveApproval) {
      const resolved = await runToolCode(
        localTool,
        toolName,
        () => resolveApproval(toolName, args, context),
      );
      if (resolved.kind === "refuse") return resolved.refusal;
      parsed.resolved = resolved;
      own = resolved.kind === "ask" ? resolved.policy : undefined;
    }
    const policy = own ? combineToolApprovalPolicies(rulePolicy, own) : rulePolicy;
    const unnamed = byAccount ? refuseUnnamedAccountApproval(toolName, policy) : undefined;
    if (unnamed) return unnamed;
    const refusal = await requireToolApproval(toolName, policy, args, context, {
      title: ownToolTitle(localTool.mcp),
      inputSchema: localTool.inputSchemaJson,
      sensitiveArguments: localTool.sensitiveArguments,
    });
    if (refusal) return refusal;
    throwIfRunCancelled(context);
    approved = { policy, input: args };
    input = args;
  }
  const mapping = context ? getActivePlatformToolDependencies(context) : undefined;
  const abortSignal = readSignal(context);
  const declared = createPrivateSet(localTool.delegatedPlatformTools ?? []);
  const allowed = createPrivateSet<string>();
  // Do not consult tenant-mutable Array prototypes when selecting authority.
  for (let index = 0; mapping && index < mapping.length; index++) {
    const entry = mapping[index]!;
    if (localTool.id !== toolName || entry.toolId !== toolName) continue;
    for (let nameIndex = 0; nameIndex < entry.platformTools.length; nameIndex++) {
      const name = entry.platformTools[nameIndex]!;
      if (declared.has(name)) allowed.add(name);
      // The grant can carry the other name of a renamed tool. The wrapper calls it by the name it declares.
      const counterpart = renamedPlatformToolNameCounterpart(name);
      if (counterpart !== undefined && declared.has(counterpart)) allowed.add(counterpart);
    }
  }
  const invocation = {};
  let active = true;
  const executionContext = context ?? {};
  const priorCallback = GetOwnPropertyDescriptor(executionContext, "executePlatformTool");
  return await intrinsicReflectApply(InvocationRun, platformWrapperInvocation, [
    invocation,
    async () => {
      const assertInvocationAuthority = (name: string) => {
        if (
          !active ||
          !context || getActivePlatformToolDependencies(context) !== mapping ||
          intrinsicReflectApply(InvocationGet, platformWrapperInvocation, []) !== invocation ||
          !allowed.has(name)
        ) {
          throw PERMISSION_DENIED.create({
            detail: `Platform operation "${name}" is not admitted for this wrapper invocation`,
          });
        }
        abortSignal?.throwIfAborted();
      };
      const executePlatformTool = async (name: string, arguments_: Record<string, unknown>) => {
        assertInvocationAuthority(name);
        const trusted = [...(sources ?? []), ...getActivePlatformDependencySources(context ?? {})]
          .filter(hasTrustedPlatformSource);
        // The declaration and the grant are checked on the declared name. The
        // call reaches the tool under the name the trusted catalog lists.
        const listedName = renamedPlatformToolNameCounterpart(name) === undefined
          ? name
          : await resolveTrustedCatalogToolName(name, trusted, context);
        const result = await executeRemoteToolFromSources(
          listedName,
          arguments_,
          context,
          [...allowed],
          trusted,
          sourcePolicy,
          {
            assertAuthority: () => assertInvocationAuthority(name),
            // This invocation's admission belongs to the wrapper. It cannot authorize a separate write, nor a
            // call the account wants approved by name.
            approve: async (source) => {
              if (accountRules) {
                const definition = definitionNamed(await source.listTools(context), listedName);
                const names = [name, listedName, renamedPlatformToolNameCounterpart(name)];
                const covering = byAccount ? approved?.policy : undefined;
                if (
                  uncoveredByWrapperApproval(
                    accountRules,
                    names,
                    readOwnProperty(definition, "annotations"),
                    covering,
                  )
                ) {
                  throw PERMISSION_DENIED.create({
                    detail: `An account approval rule covers "${name}", and "${toolName}" cannot ` +
                      "ask for its approval. The call did not run.",
                  });
                }
              }
              if (catalogApprovalPolicy(listedName)) {
                const catalog = await source.listTools(context);
                const definition = definitionNamed(catalog, listedName);
                if (catalogApprovalRequired(listedName, definition?.parameters)) {
                  requireDirectCall(listedName);
                }
              }
              return undefined;
            },
            catalogRefresh: { done: false },
          },
        );
        if (!result.handled) throw new Error(`Platform operation "${name}" is unavailable`);
        return result.result;
      };
      try {
        // Keep the original context identity: terminal and native-input authority
        // are private host associations and must not be lost through object spread.
        DefineProperty(executionContext, "executePlatformTool", {
          value: executePlatformTool,
          enumerable: false,
          configurable: true,
        });
        // A gated tool asks under the name it is configured as, which its execute reads from `this.id`;
        // every other tool keeps its own receiver.
        const receiver = intrinsicHasOwn(localTool, "approval") || approved !== undefined
          ? intrinsicObjectCreate(localTool, { id: { value: toolName, enumerable: true } })
          : localTool;
        if (approved) grantToolCallApproval(receiver, toolName, approved.policy, approved.input);
        if (parsed) provideParsedToolInput(receiver, input, parsed.value, parsed.resolved);
        try {
          // A `tool()` confirms its own start, after the approval it may still ask for.
          const confirmsItself = isConfirmingExecute(localTool.execute);
          const execute = () =>
            runToolCode(
              localTool,
              toolName,
              () => intrinsicReflectApply(localTool.execute, receiver, [input, executionContext]),
            );
          const dispatch = () => dispatchWithTerminalRunControl(context, execute);
          const run = confirmsItself
            ? dispatch
            : () => runConfirmed(toolName, approved !== undefined, context, dispatch);
          return await (approved && coversSource
            ? withCoveredApproval(executionContext, toolName, approved.policy, approved.input, run)
            : run());
        } finally {
          if (approved) revokeToolCallApproval(receiver);
        }
      } finally {
        active = false;
        if (priorCallback) {
          DefineProperty(executionContext, "executePlatformTool", priorCallback);
        } else DeleteProperty(executionContext, "executePlatformTool");
      }
    },
  ]);
}

/** The policy the rules set for a call, and whether one of the account's rules is among them. */
type RulePolicy = {
  policy?: ToolApprovalPolicy;
  byAccount: boolean;
  accountRules?: readonly AccountApprovalRule[];
  /**
   * The platform's catalog asks for this approval. When no rule names approvers, its approvers are the project's, so
   * the source's own policy, which names others, asks separately.
   */
  byCatalog?: boolean;
};

type RuleApproval = { refusal: unknown } | {
  catalogApproval: boolean;
  input: Record<string, unknown>;
  policy: ToolApprovalPolicy;
  /** The call that sends `input`, when its source prepared it before the ask. */
  prepared?: PreparedRemoteToolCall;
};

/** Run `run` with the context's gate covering the call `policy` approved, then restore the gate. */
async function withCoveredApproval<T>(
  context: ToolExecutionContext,
  toolName: string,
  policy: ToolApprovalPolicy,
  input: Record<string, unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const prior = GetOwnPropertyDescriptor(context, "requestToolApproval");
  const gate = prior?.value;
  // A gate the host fixed in place stays: the tool may then ask again, which is stricter, never looser.
  if (typeof gate !== "function" || prior!.configurable !== true) return await run();
  // Keep the context's identity: private host associations are keyed on it.
  DefineProperty(context, "requestToolApproval", {
    value: inheritAccountApprovalRules(
      coverToolApprovalGate(gate as ToolApprovalGate, toolName, policy, input),
      gate as ToolApprovalGate,
    ),
    enumerable: prior!.enumerable,
    configurable: true,
    writable: prior!.writable,
  });
  try {
    return await run();
  } finally {
    DefineProperty(context, "requestToolApproval", prior!);
  }
}

function isAllowedBySourcePolicy(
  name: string,
  policy: SourceIntegrationPolicyManifest,
  entry?: unknown,
  remoteDefinitions: ToolDefinition[] = [],
  strictConfiguredToolsOnly = false,
): boolean {
  if (!isReservedPlatformToolName(name)) {
    return isIntegrationToolAllowedBySourcePolicy(name, policy);
  }
  if (hasTrustedHostToolProvenance(entry)) return true;
  if (strictConfiguredToolsOnly && isActiveEvalMockTool(name, entry)) return true;
  for (let index = 0; index < remoteDefinitions.length; index++) {
    if (!intrinsicHasOwn(remoteDefinitions, index)) continue;
    const definition = remoteDefinitions[index]!;
    if (definition.name === name && trustedPlatformDefinitions.get(definition) === true) {
      return true;
    }
  }
  return false;
}

/**
 * One call refreshes cached catalogs at most once: a name no catalog lists
 * makes each eligible source refetch before the call is refused.
 */
type CatalogRefreshState = { done: boolean };

async function findSourceWithTool(
  sources: readonly RemoteToolSource[],
  isEligible: (source: RemoteToolSource) => boolean,
  toolName: string,
  context: ToolExecutionContext | undefined,
  catalogRefresh: CatalogRefreshState | undefined,
): Promise<RemoteToolSource | undefined> {
  const find = () =>
    findSequential(
      sources,
      async (candidate) =>
        isEligible(candidate) && await sourceHasTool(candidate, toolName, context),
    );
  const found = await withMcpListingScope(find);
  if (found || !catalogRefresh || catalogRefresh.done) return found;
  catalogRefresh.done = true;
  return await withRemoteToolCatalogRefresh(() => withMcpListingScope(find));
}

async function resolveTrustedPlatformSource(
  name: string,
  sources: RemoteToolSource[] = [],
  context?: ToolExecutionContext,
  catalogRefresh?: CatalogRefreshState,
): Promise<RemoteToolSource | undefined> {
  if (!isReservedPlatformToolName(name)) return undefined;
  return await findSourceWithTool(
    sources,
    hasTrustedPlatformSource,
    name,
    context,
    catalogRefresh,
  );
}

const logger = serverLogger.component("agent");
const intrinsicReflectApply = Reflect.apply;
const intrinsicObjectEntries = Object.entries;
const intrinsicHasOwn = Object.hasOwn;
const intrinsicObjectCreate = Object.create;
const intrinsicIsArray = Array.isArray;
const intrinsicArrayPush = Array.prototype.push;
const intrinsicArraySlice = Array.prototype.slice;
const intrinsicArrayIncludes = Array.prototype.includes;
const intrinsicStringStartsWith = String.prototype.startsWith;

function intrinsicIncludes<T>(values: readonly T[], value: T): boolean {
  return intrinsicReflectApply(intrinsicArrayIncludes, values, [value]);
}

function intrinsicStartsWith(value: string, prefix: string): boolean {
  return intrinsicReflectApply(intrinsicStringStartsWith, value, [prefix]);
}

function filterToolDefinitions(
  definitions: readonly ToolDefinition[],
  predicate: (definition: ToolDefinition) => boolean,
): ToolDefinition[] {
  const filtered: ToolDefinition[] = [];
  for (let index = 0; index < definitions.length; index++) {
    if (!intrinsicHasOwn(definitions, index)) continue;
    const definition = definitions[index]!;
    if (predicate(definition)) intrinsicReflectApply(intrinsicArrayPush, filtered, [definition]);
  }
  return filtered;
}

/**
 * Result of parsing tool arguments.
 */
export interface ParsedToolArgs {
  args: Record<string, unknown>;
  error?: string;
}

/**
 * Parse tool arguments from raw string or object.
 * Returns parsed args and optional error message.
 */
export function parseToolArgs(
  rawArgs: string | Record<string, unknown>,
): ParsedToolArgs {
  try {
    // Handle empty string or whitespace-only string as empty object
    if (typeof rawArgs === "string") {
      const trimmed = stripLeadingEmptyObjectPlaceholder(rawArgs);
      if (trimmed === "" || trimmed === "{}") {
        return { args: {} };
      }

      rawArgs = trimmed;
    }

    const parsed = typeof rawArgs === "string" ? privateJsonParse(rawArgs) : rawArgs;

    if (!parsed || typeof parsed !== "object" || intrinsicIsArray(parsed)) {
      return { args: {}, error: "Tool call arguments must be a JSON object" };
    }

    return { args: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      args: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Check if a tool is dynamic (for SSE event formatting): the tool object in the
 * agent config or the project registry entry says so. Remote-source tools under
 * a canonical integration name live only in the agent config.
 */
export function isDynamicTool(
  name: string,
  toolsConfig?: boolean | Record<string, ToolConfigEntry>,
): boolean {
  const entry = typeof toolsConfig === "object" && intrinsicHasOwn(toolsConfig, name)
    ? toolsConfig[name]
    : undefined;
  return (typeof entry === "object" && entry.type === "dynamic") ||
    toolRegistry.get(name)?.type === "dynamic";
}

/**
 * Read a tool's declared state labels for the chat stream, from the tool object
 * in the agent config or from the project registry entry.
 *
 * The declaration lives next to the tool's code (`tool({ display: … })`), so
 * only the server knows it. A deployed page renders whatever the stream tells
 * it, which is why the label has to travel with the call rather than be looked
 * up in the browser.
 */
export function getToolDisplay(
  name: string,
  toolsConfig?: boolean | Record<string, ToolConfigEntry>,
): Readonly<ToolDisplay> | undefined {
  const entry = typeof toolsConfig === "object" && intrinsicHasOwn(toolsConfig, name)
    ? toolsConfig[name]
    : undefined;
  const declared = typeof entry === "object" ? entry.display : undefined;
  return normalizeToolDisplay(declared) ?? normalizeToolDisplay(toolRegistry.get(name)?.display);
}

/**
 * The arguments a tool marks as sensitive, from the tool object in the agent config and from the
 * project registry entry. Both count, so a copy that lost the marks never shows the values.
 */
export function getToolSensitiveArguments(
  name: string,
  toolsConfig?: boolean | Record<string, ToolConfigEntry>,
): readonly string[] {
  const entry = typeof toolsConfig === "object" && intrinsicHasOwn(toolsConfig, name)
    ? toolsConfig[name]
    : undefined;
  const configured = typeof entry === "object" ? readSensitiveArguments(entry, name) : undefined;
  const registered = toolRegistry.get(name);
  return concatPrivateArrays(
    configured ?? [],
    (registered && readSensitiveArguments(registered, name)) ?? [],
  );
}

/**
 * Tool configuration entry from agent config.
 * Can be a boolean (true to enable from registry) or a Tool instance.
 */
export type ToolConfigEntry = Tool | boolean;

type ConfiguredTools = boolean | Record<string, ToolConfigEntry> | undefined;

function getConfiguredRemoteToolName(
  entry: ToolConfigEntry | undefined,
): string | undefined {
  return typeof entry === "object" ? getRemoteToolProvenance(entry) : undefined;
}

function getConfiguredToolAuthorizationName(
  toolName: string,
  entry: ToolConfigEntry | undefined,
): string {
  return getConfiguredRemoteToolName(entry) ?? toolName;
}

function isRemoteToolAllowed(
  toolName: string,
  allowedRemoteToolNames: readonly string[] | undefined,
): boolean {
  return allowedRemoteToolNames === undefined ||
    intrinsicIncludes(allowedRemoteToolNames, toolName);
}

/**
 * A ceiling entry for either name of a renamed platform tool covers that one
 * tool. Only a tool of the trusted platform catalog is matched this way.
 */
function includesRemoteToolName(
  names: readonly string[],
  toolName: string,
  trustedPlatform: boolean,
): boolean {
  if (intrinsicIncludes(names, toolName)) return true;
  const renamed = trustedPlatform ? renamedPlatformToolNameCounterpart(toolName) : undefined;
  return renamed !== undefined && intrinsicIncludes(names, renamed);
}

/**
 * Resolve a configured tool name for a caller: the caller's own tool by short
 * name first, then an exact registry id — returning only tools visible to the
 * caller (owner-aware).
 */
export function resolveVisibleRegistryTool(
  name: string,
  callerAgentId?: string,
): Tool | undefined {
  if (callerAgentId !== undefined) {
    for (const tool of toolRegistry.getAll().values()) {
      if (tool.ownerAgentId === callerAgentId && tool.shortName === name) {
        return tool;
      }
    }
  }
  const tool = toolRegistry.get(name);
  return tool && isToolVisibleTo(tool, { agentId: callerAgentId }) ? tool : undefined;
}

function formatAvailableToolNames(names: Iterable<string>): string {
  const sorted = [...new Set(names)].sort(compareStrings);
  return sorted.length > 0 ? sorted.join(", ") : "(none)";
}

/** What integration discovery established, for explaining an unresolved registered-server tool. */
type RegisteredMcpServerToolCatalog =
  | "discovered"
  | "no_credentials"
  | "unavailable"
  | "not_listed";

function classifyRegisteredMcpServerToolCatalog(
  integrationDiscovery: RemoteIntegrationToolDiscoveryResult | undefined,
  integrationCatalogDiscovered: boolean,
): RegisteredMcpServerToolCatalog {
  if (integrationDiscovery === undefined) return "not_listed";
  if (integrationDiscovery.status !== "ok") return "unavailable";
  return integrationCatalogDiscovered ? "discovered" : "no_credentials";
}

/**
 * Platform tools (`veryfront__*`) reach a run only through a trusted Veryfront
 * platform tool source, which Veryfront Studio injects and a server-side
 * Veryfront API token provides. Without one, a deployed or local app cannot
 * load them, so an agent that names them fails here instead of running with
 * no tools and answering from model memory.
 */
function throwUnloadablePlatformToolsError(toolNames: string[]): never {
  const one = toolNames.length === 1;
  const list = toolNames.toSorted(compareStrings).join(", ");
  throw toError(
    createError({
      type: "agent",
      message:
        `Agent tools name ${one ? "a Veryfront platform tool" : "Veryfront platform tools"} ` +
        `this runtime cannot load: ${list}. Platform tools load only in Veryfront Studio or with ` +
        "a server-side Veryfront API token (VERYFRONT_API_KEY, VERYFRONT_API_TOKEN, " +
        "VERYFRONT_API_TOKEN_FILE or veryfront login) and VERYFRONT_PROJECT_SLUG. For project knowledge search, " +
        `remove ${one ? "this entry" : "these entries"} and set knowledge: true on the agent.`,
    }),
  );
}

function childCatalogErrorReason(failure?: { status?: number }): string {
  if (!failure) return "does not offer the requested tools for this run";
  if (failure.status === 401 || failure.status === 403) return "refused access for this run";
  return "could not be read";
}

/** The diagnostic lists project tools and belongs in the server log only. */
export class UnknownConfiguredToolsError extends Error {}

function throwUnknownConfiguredToolsError(
  unknownToolNames: string[],
  availableLocalToolNames: Iterable<string>,
  availableRemoteToolNames: Iterable<string>,
  registeredMcpServerToolCatalog: RegisteredMcpServerToolCatalog,
): never {
  const unknownList = unknownToolNames.toSorted(compareStrings).join(", ");
  const availableNames = formatAvailableToolNames([
    ...availableLocalToolNames,
    ...availableRemoteToolNames,
  ]);

  throw toError(
    createError({
      type: "agent",
      message:
        `Unknown tool reference${unknownToolNames.length === 1 ? "" : "s"}: ${unknownList}. ` +
        `Tool names must exactly match tool({ id: "..." }). Available tools: ${availableNames}` +
        describeUnresolvedRegisteredMcpServerTools(
          unknownToolNames,
          registeredMcpServerToolCatalog,
        ),
    }),
    UnknownConfiguredToolsError,
  );
}

/**
 * Why a `<slug>__<tool>` name whose slug is no catalog integration did not
 * resolve. Only the API knows which servers a project registers, so the
 * runtime names what it could not find rather than guessing.
 */
function describeUnresolvedRegisteredMcpServerTools(
  unknownToolNames: readonly string[],
  catalog: RegisteredMcpServerToolCatalog,
): string {
  if (catalog === "not_listed") return "";
  const names = unknownToolNames.filter((name) => parseRegisteredMcpServerToolName(name) !== null)
    .toSorted(compareStrings);
  if (names.length === 0) return "";
  const list = names.join(", ");
  const one = names.length === 1;
  if (catalog === "no_credentials") {
    const notIntegration = one
      ? "is not a Veryfront integration tool"
      : "are not Veryfront integration tools";
    return `. ${list} ${notIntegration}. ` +
      "Tools of an MCP server registered on a Veryfront project need a connected Veryfront project, " +
      "and this runtime has no Veryfront API credentials. Set VERYFRONT_API_KEY or run " +
      "`veryfront login`, then link the project with `veryfront link <slug>`.";
  }
  if (catalog === "unavailable") {
    return `. The project's integration and MCP server tools could not be listed, ` +
      `so ${list} could not be resolved.`;
  }
  return `. ${list} ${one ? "names" : "name"} neither a Veryfront integration tool ` +
    "nor a tool that an active MCP server registered on this project lists. " +
    "A disabled server lists no tools.";
}

/**
 * The definition of a selected tool of a registered MCP server that the API
 * did not list although it listed other tools of that server: the server's
 * allowed tools leave it out, or the server no longer offers it. The call goes
 * to the API, which answers with the reason as a tool error.
 */
function registeredMcpServerToolPlaceholder(
  toolName: string,
  server: { slug: string; tool: string },
): ToolDefinition {
  return {
    name: toolName,
    description: `Tool ${server.tool} of the MCP server ${server.slug}, registered on this ` +
      "project. The project does not list it now; a call returns the reason.",
    parameters: { type: "object", properties: {} },
  };
}

async function getUnconnectedIntegrationToolDefinition(
  toolName: string,
  discoveredToolNames: Iterable<string>,
  discovery: RemoteIntegrationToolDiscoveryResult | undefined,
  catalogDiscovered: boolean,
  allowedRemoteToolNames: string[] | undefined,
): Promise<ToolDefinition | undefined> {
  if (
    !catalogDiscovered || discovery?.status !== "ok" ||
    !isRemoteToolAllowed(toolName, allowedRemoteToolNames)
  ) {
    return undefined;
  }
  const integration = parseIntegrationToolIdentity(toolName)?.integration;
  if (integration === undefined) return undefined;
  let integrationDiscovered = false;
  for (const discovered of discoveredToolNames) {
    if (parseIntegrationToolIdentity(discovered)?.integration === integration) {
      integrationDiscovered = true;
      break;
    }
  }
  // A registered server's slug is never a catalog name. When the API listed
  // other tools of the server, let the API answer why it left this one out.
  const registeredServerTool = parseRegisteredMcpServerToolName(toolName);
  if (registeredServerTool !== null) {
    return integrationDiscovered
      ? registeredMcpServerToolPlaceholder(toolName, registeredServerTool)
      : undefined;
  }
  if (integrationDiscovered) return undefined;
  return getCatalogToolDefinition(toolName);
}

async function getRemoteToolDefinitions(options?: {
  onSourceListFailure?: (source: RemoteToolSource, error: unknown) => void;
  includeIntegrationTools?: boolean;
  allowedRemoteToolNames?: string[];
  remoteToolSources?: RemoteToolSource[];
  remoteToolContext?: ToolExecutionContext;
  onIntegrationToolDiscovery?: (result: RemoteIntegrationToolDiscoveryResult) => void;
  onIntegrationCatalogDiscovered?: () => void;
  discoveredIntegrationToolNames?: Set<string>;
  /**
   * Observe each source's own listing and the definitions it contributed after
   * the ceiling and de-duplication.
   */
  onSourceDefinitions?: (source: RemoteToolSource, definitions: SourceDefinitions) => void;
}): Promise<ToolDefinition[]> {
  const remoteToolContext = options?.remoteToolContext;
  const definitions: ToolDefinition[] = [];
  const seenToolNames = createPrivateSet<string>();

  const addDefinition = (definition: ToolDefinition, trustedPlatform = false): void => {
    if (seenToolNames.has(definition.name)) {
      return;
    }
    if (
      options?.allowedRemoteToolNames &&
      !includesRemoteToolName(options.allowedRemoteToolNames, definition.name, trustedPlatform)
    ) {
      return;
    }
    if (trustedPlatform) {
      trustedPlatformDefinitions.set(definition, true);
      markTrustedPlatformPolicyToolDefinition(definition);
    }
    seenToolNames.add(definition.name);
    intrinsicReflectApply(intrinsicArrayPush, definitions, [definition]);
  };

  const sources = options?.remoteToolSources ?? [];
  const listSource = async (source: RemoteToolSource) => {
    try {
      const sourceDefs = await source.listTools(remoteToolContext);
      const firstContributed = definitions.length;
      appendSourceDefinitions(source, sourceDefs, addDefinition);
      options?.onSourceDefinitions?.(source, {
        listed: sourceDefs,
        contributed: intrinsicReflectApply(intrinsicArraySlice, definitions, [
          firstContributed,
        ]),
      });
    } catch (error) {
      options?.onSourceListFailure?.(source, error);
      logger.warn("Failed to fetch remote tool definitions from source", {
        sourceId: source.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  await withMcpListingScope(async () => {
    for (let index = 0; index < sources.length; index++) {
      if (intrinsicHasOwn(sources, index)) await listSource(sources[index]!);
    }
  });

  if (options?.includeIntegrationTools === false) {
    return definitions;
  }

  try {
    const { getRemoteIntegrationToolDiscoveryWithEvidence } = await import(
      "#veryfront/integrations/remote-tools.ts"
    );
    const discovery = await getRemoteIntegrationToolDiscoveryWithEvidence(remoteToolContext, {
      onDiscoveredToolName: (name) => options?.discoveredIntegrationToolNames?.add(name),
      onCatalogDiscovered: options?.onIntegrationCatalogDiscovered,
    });
    options?.onIntegrationToolDiscovery?.(discovery);
    if (discovery.status === "ok") {
      forEachPrivateArray(discovery.tools, (def) => addDefinition(def));
    }
  } catch {
    return definitions;
  }

  return definitions;
}

function appendSourceDefinitions(
  source: RemoteToolSource,
  sourceDefs: ToolDefinition[],
  addDefinition: (definition: ToolDefinition, trustedPlatform?: boolean) => void,
): void {
  for (let index = 0; index < sourceDefs.length; index++) {
    if (intrinsicHasOwn(sourceDefs, index)) {
      const definition = sourceDefs[index]!;
      if (isReservedPlatformToolName(definition.name) && !hasTrustedPlatformSource(source)) {
        continue;
      }
      addDefinition(definition, hasTrustedPlatformSource(source));
    }
  }
}

async function sourceHasTool(
  source: RemoteToolSource,
  toolName: string,
  context?: ToolExecutionContext,
): Promise<boolean> {
  return (await source.listTools(context)).some((definition) => definition.name === toolName);
}

async function executeRemoteToolFromSources(
  toolName: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  allowedRemoteToolNames: string[] | undefined,
  remoteToolSources: RemoteToolSource[] | undefined,
  sourceIntegrationPolicy?: SourceIntegrationPolicyManifest,
  dispatch?: {
    selectedSource?: RemoteToolSource;
    assertAuthority?: () => void;
    catalogRefresh?: CatalogRefreshState;
    /** The configuration switches this renamed platform tool off under either name. */
    platformToolSwitchedOff?: boolean;
    /** Asks under the agent's tool approval rules once the source is chosen: the refusal, or the call approved. */
    approve?: (source: RemoteToolSource) => Promise<RuleApproval | undefined>;
  },
): Promise<{ handled: boolean; result?: unknown }> {
  const selectedSource = dispatch?.selectedSource;
  const source = selectedSource ?? await findSourceWithTool(
    remoteToolSources ?? [],
    (candidate) => !isReservedPlatformToolName(toolName) || hasTrustedPlatformSource(candidate),
    toolName,
    context,
    dispatch?.catalogRefresh,
  );
  if (source) {
    if (dispatch?.platformToolSwitchedOff && hasTrustedPlatformSource(source)) {
      throw PERMISSION_DENIED.create({ detail: `Tool "${toolName}" is disabled for this agent` });
    }
    if (
      allowedRemoteToolNames &&
      !includesRemoteToolName(allowedRemoteToolNames, toolName, hasTrustedPlatformSource(source))
    ) {
      throw PERMISSION_DENIED.create({ detail: `Tool "${toolName}" is not allowed for this run` });
    }

    if (
      sourceIntegrationPolicy &&
      !isIntegrationToolAllowedBySourcePolicy(toolName, sourceIntegrationPolicy) &&
      !(isReservedPlatformToolName(toolName) && hasTrustedPlatformSource(source))
    ) {
      throw new Error(`Tool "${toolName}" is not allowed by the source integration policy`);
    }
    const approval = await dispatch?.approve?.(source);
    if (approval && "refusal" in approval) return { handled: true, result: approval.refusal };
    if (approval) input = approval.input;
    const send = (args: Record<string, unknown> = input) => {
      // Discovery and terminal admission can both suspend. The owner may have
      // settled during either await, so check at the actual effect boundary.
      dispatch?.assertAuthority?.();
      const { prepared } = approval ?? {};
      const execute = () =>
        prepared ? prepared.execute(context) : source.executeTool(toolName, args, context);
      if (!approval || !context) return execute();
      // The source may run a tool that asks under its own policy, as a project tool in a sandbox does: the
      // approval just given covers that ask when it is at least as strict, so the call asks once.
      return withCoveredApproval(
        context,
        toolName,
        approval.policy,
        approval.input,
        execute,
      );
    };
    const dispatchCall = () =>
      hasTrustedPlatformSource(source)
        ? executeTerminalRunTool(toolName, input, context, send)
        : dispatchWithTerminalRunControl(context, () => send());
    return {
      handled: true,
      // A source that asks under its own policy confirms the start itself, after that approval.
      result: await (isConfirmingSource(source)
        ? dispatchCall()
        : runConfirmed(toolName, approval !== undefined, context, dispatchCall)),
    };
  }

  return { handled: false };
}

export function resolveConfiguredTool(
  toolsConfig: ConfiguredTools,
  toolName: string,
  context?: ToolExecutionContext,
  options?: {
    allowIntegrationStyleConcreteTools?: boolean;
  },
): Tool | null {
  if (!toolsConfig) {
    return null;
  }

  // Registry-backed lookups (`tools: true` and `{ name: true }` entries) are
  // owner-aware: another agent's owned tool behaves as if it does not exist.
  // Tool objects embedded directly in the config record were bound by the
  // agent author and pass through as-is.
  if (toolsConfig === true) {
    const registryTool = toolRegistry.get(toolName);
    return registryTool && isToolVisibleTo(registryTool, context) ? registryTool : null;
  }

  const configuredEntry = toolsConfig[toolName];
  if (configuredEntry === true) {
    const registryTool = toolRegistry.get(toolName);
    return registryTool && isToolVisibleTo(registryTool, context) ? registryTool : null;
  }

  if (configuredEntry && typeof configuredEntry === "object") {
    if (
      options?.allowIntegrationStyleConcreteTools !== true &&
      getConfiguredRemoteToolName(configuredEntry) === undefined &&
      !hasTrustedHostToolProvenance(configuredEntry)
    ) {
      assertLocalToolId(toolName);
      assertLocalToolId(configuredEntry.id);
    }
    return configuredEntry;
  }

  return null;
}

export function executeConfiguredTool(
  ...args: Parameters<typeof executeConfiguredToolImplementation>
): Promise<unknown> {
  const managed = applyRecoveryToolExecutionPolicy(
    { toolName: args[0], input: args[1] },
    () => executeConfiguredToolImplementation(...args),
  );
  return managed ?? executeConfiguredToolImplementation(...args);
}

/**
 * A call under the previous name of a renamed platform tool reaches the tool
 * the trusted platform catalog lists under its current name. A tool that
 * exists under the called name, configured, local or remote, always wins, and
 * the resolved name passes every check the current name passes.
 */
async function resolveRenamedPlatformCallName(
  toolName: string,
  toolsConfig: ConfiguredTools,
  context: ToolExecutionContext | undefined,
  remoteToolSources: RemoteToolSource[] | undefined,
): Promise<string> {
  const currentName = currentPlatformToolName(toolName);
  if (currentName === toolName) return toolName;
  const configured = typeof toolsConfig === "object" ? toolsConfig : undefined;
  if (
    typeof configured?.[toolName] === "object" ||
    // A `false` entry under either name, in either spelling, still applies.
    isRenamedPlatformToolSwitchedOff(toolName, (name) => configured?.[name] === false) ||
    resolveVisibleRegistryTool(toolName, context?.agentId)
  ) return toolName;
  // A source that cannot list its catalog does not list the tool; dispatch reports its own failure.
  const lists = async (candidate: RemoteToolSource, name: string) => {
    try {
      return await sourceHasTool(candidate, name, context);
    } catch {
      return false;
    }
  };
  // An external tool with the called name is a different tool and is called as it is.
  if (
    await findSequential(
      remoteToolSources ?? [],
      async (candidate) => !hasTrustedPlatformSource(candidate) && await lists(candidate, toolName),
    )
  ) return toolName;
  const listedBy = (name: string) =>
    findSequential(
      remoteToolSources ?? [],
      async (candidate) => hasTrustedPlatformSource(candidate) && await lists(candidate, name),
    );
  if (await listedBy(toolName)) return toolName;
  if (await listedBy(currentName)) return currentName;
  // A platform tool the host bound into the configuration under its current name.
  return hasTrustedHostToolProvenance(configured?.[currentName]) ? currentName : toolName;
}

/** Whether the configuration switches a renamed platform tool off under either name. */
function isPlatformToolSwitchedOff(toolName: string, toolsConfig: ConfiguredTools): boolean {
  return typeof toolsConfig === "object" && toolsConfig !== null &&
    isRenamedPlatformToolSwitchedOff(toolName, (name) => toolsConfig[name] === false);
}

async function executeConfiguredToolImplementation(
  toolName: string,
  input: Record<string, unknown>,
  toolsConfig: ConfiguredTools,
  context?: ToolExecutionContext,
  allowedRemoteToolNames?: string[],
  remoteToolSources?: RemoteToolSource[],
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest = {
    schemaVersion: 1,
    mode: "unrestricted",
  },
  options?: {
    strictConfiguredToolsOnly?: boolean;
    frameworkLocalTools?: Record<string, Tool>;
    /** The agent's tool approval rules (`AgentConfig.toolApproval`). */
    toolApprovalRules?: readonly SnapshotAgentToolApprovalRule[];
    /** Hosted catalog fallback when the runtime credential cannot discover integrations. */
    forwardedRemoteToolDefinitions?: ToolDefinition[];
  },
): Promise<unknown> {
  const ownershipCheck = assertExecutionOwnership();
  if (ownershipCheck) await ownershipCheck;
  if (toolsConfig === false) {
    throw PERMISSION_DENIED.create({ detail: `Tool "${toolName}" is disabled for this agent` });
  }
  // Only a call under a previous name is resolved, so every other call
  // dispatches without an added asynchronous step.
  if (!options?.strictConfiguredToolsOnly && currentPlatformToolName(toolName) !== toolName) {
    toolName = await resolveRenamedPlatformCallName(
      toolName,
      toolsConfig,
      context,
      remoteToolSources,
    );
  }
  const configuredEntry = toolsConfig === true ? undefined : toolsConfig?.[toolName];
  // An entry that switches a renamed platform tool off under either name, in
  // either spelling, holds at execution for the trusted platform tool only.
  const platformToolSwitchedOff = isPlatformToolSwitchedOff(toolName, toolsConfig);
  if (platformToolSwitchedOff && hasTrustedHostToolProvenance(configuredEntry)) {
    throw PERMISSION_DENIED.create({ detail: `Tool "${toolName}" is disabled for this agent` });
  }
  const configuredRemoteToolName = getConfiguredRemoteToolName(configuredEntry);
  const authorizationToolName = getConfiguredToolAuthorizationName(toolName, configuredEntry);
  let selectedSource: RemoteToolSource | undefined;
  const catalogRefresh: CatalogRefreshState = { done: false };

  if (
    sourceIntegrationPolicy &&
    !isAllowedBySourcePolicy(
      authorizationToolName,
      sourceIntegrationPolicy,
      configuredEntry === true || configuredEntry === undefined
        ? resolveVisibleRegistryTool(toolName, context?.agentId)
        : configuredEntry,
      [],
      options?.strictConfiguredToolsOnly,
    ) &&
    !((configuredEntry === undefined || configuredEntry === true) &&
      (selectedSource = await resolveTrustedPlatformSource(
        authorizationToolName,
        remoteToolSources,
        context,
        catalogRefresh,
      )))
  ) {
    throw new Error(
      `Tool "${authorizationToolName}" is not allowed by the source integration policy`,
    );
  }

  assertConfiguredRemoteToolAllowed(configuredRemoteToolName, allowedRemoteToolNames);

  // The agent's and its account's tool approval rules, applied once on whichever path runs the call. Rules that cannot
  // be read throw here, so the call does not run with them left out.
  const reading = readAccountApprovalRules(
    context?.requestToolApproval,
    readSignal(context),
  );
  const accountRules = reading ? await reading : undefined;
  const rules = options?.toolApprovalRules;
  const otherToolName = rules === undefined && accountRules === undefined
    ? undefined
    : renamedPlatformToolNameCounterpart(toolName);
  /** Whether `name` is a tool of the project's own, which an agent can have beside the platform tool. */
  const isOtherTool = (name: string) => {
    const configured = typeof toolsConfig === "object" ? toolsConfig?.[name] : undefined;
    const own = typeof configured === "object"
      ? configured
      : resolveVisibleRegistryTool(name, context?.agentId);
    return own !== undefined && !hasTrustedHostToolProvenance(own);
  };
  /** The policy for a call: the agent's rules, and approval at all when the account requires it. */
  const policyUnderRules = (
    annotations: ToolHints | undefined,
    trusted: boolean,
    ownNames: readonly (string | undefined)[] = [],
    startsChildAgent = false,
  ): RulePolicy => {
    const names = [toolName, authorizationToolName, trusted ? otherToolName : undefined];
    for (let index = 0; index < ownNames.length; index++) pushPrivateArray(names, ownNames[index]);
    // A rule that names a platform tool covers it under every name it has, except one that is another tool of this
    // agent. A project or external tool is matched by its own name only.
    const policy = agentToolApprovalPolicy(rules, {
      name: toolName,
      otherNames: trusted ? platformToolSpellings(names, isOtherTool) : undefined,
      annotations,
    });
    const required = accountRulesPolicy(
      accountRules,
      names,
      startsChildAgent ? HARMLESS : annotations,
      trusted,
    );
    return {
      policy: required ? combineToolApprovalPolicies(policy ?? {}, required) : policy,
      byAccount: required !== undefined,
      accountRules,
    };
  };
  const localRulePolicy = (tool: Tool): RulePolicy => {
    const trusted = hasTrustedHostToolProvenance(tool);
    const provenance = getRemoteToolProvenance(tool);
    const ruled = policyUnderRules(
      readOwnProperty(tool.mcp, "annotations"),
      trusted,
      [tool.id, provenance],
      isFrameworkChildRunTool(tool),
    );
    const remoteName = trusted && provenance;
    if (
      !remoteName || !catalogApprovalPolicy(remoteName) ||
      !catalogApprovalRequired(remoteName, tool.inputSchemaJson)
    ) return ruled;
    if (remoteName !== toolName) requireDirectCall(remoteName);
    return {
      ...ruled,
      policy: combineToolApprovalPolicies(ruled.policy ?? {}, {}),
      byCatalog: true,
    };
  };
  const askRemoteRules = async (
    source: RemoteToolSource | undefined,
  ): Promise<RuleApproval | undefined> => {
    const checkCatalog = catalogApprovalPolicy(toolName) !== undefined &&
      (source === undefined || hasTrustedPlatformSource(source));
    if (
      rules === undefined && accountRules === undefined && !checkCatalog &&
      !parseRegisteredMcpServerToolName(toolName)
    ) return undefined;
    let definition: ToolDefinition | undefined;
    const findDefinition = async () => {
      if (definition) return;
      let definitions: ToolDefinition[];
      if (source) {
        definitions = await source.listTools(context);
      } else if (parseRegisteredMcpServerToolName(toolName) || isRemoteIntegrationTool(toolName)) {
        // A registered server's tool and an ordinary integration tool have no source here: discovery lists
        // their definitions, with the titles the checker shows.
        const discovery = await getRemoteIntegrationToolDiscoveryWithEvidence(context);
        definitions = [
          ...(discovery.status === "ok" ? discovery.tools : []),
          ...(options?.forwardedRemoteToolDefinitions ?? []),
        ];
      } else return;
      // Only the trusted platform catalog may list a renamed platform tool under the other name of its pair;
      // in any other source a tool with the other name is a different tool.
      definition = definitionNamed(definitions, toolName) ??
        (otherToolName !== undefined && source !== undefined && hasTrustedPlatformSource(source)
          ? definitionNamed(definitions, otherToolName)
          : undefined);
    };
    // A project registration or a catalog policy can require approval independently of agent rules.
    if (
      checkCatalog || agentToolApprovalReadsDestructive(rules) ||
      agentToolApprovalReadsDestructive(accountRules) ||
      parseRegisteredMcpServerToolName(toolName)
    ) {
      await findDefinition();
    }
    const trusted = source !== undefined && hasTrustedPlatformSource(source);
    const { policy: rulePolicy, byAccount } = policyUnderRules(
      readOwnProperty(definition, "annotations"),
      trusted,
    );
    const registration = definition?.registeredMcpServer;
    const catalogApproval = checkCatalog &&
      catalogApprovalRequired(toolName, definition?.parameters);
    const byCatalog = registration?.approvalRequired || catalogApproval;
    const effectiveRulePolicy = byCatalog
      ? combineToolApprovalPolicies(rulePolicy ?? {}, {})
      : rulePolicy;
    if (effectiveRulePolicy === undefined) return undefined;
    // A source that asks for its tool's own approval publishes it: a static policy combines with the rule, so the
    // one approval asked here covers the source's own request.
    await findDefinition();
    const sourcePolicy = definition?.approval === undefined
      ? undefined
      : readToolApprovalMetadata(definition.approval, toolName);
    // An approval the catalog or a registration asks for has the project's approvers unless a rule names others. The
    // source's policy names its own, so it asks separately: combined, one of them alone could release the call.
    const policy = sourcePolicy && !isPerCallToolApprovalPolicy(sourcePolicy) &&
        !(byCatalog && effectiveRulePolicy.approvers === undefined)
      ? combineToolApprovalPolicies(effectiveRulePolicy, sourcePolicy)
      : effectiveRulePolicy;
    if (byAccount) {
      const unnamed = refuseUnnamedAccountApproval(toolName, policy);
      if (unnamed) return { refusal: unnamed };
    }
    const called = snapshotToolApprovalArguments(toolName, input);
    // The approver sees what is sent. A tool that ends the run settles its arguments while it ends it.
    const prepared = source === undefined || isTerminalRunToolName(toolName)
      ? undefined
      : await prepareRemoteToolCall(source, toolName, called, context);
    const args = prepared ? snapshotToolApprovalArguments(toolName, prepared.input) : called;
    const refusal = await requireToolApproval(
      toolName,
      policy,
      args,
      context,
      {
        ...(registration ? { mcpServerId: registration.id } : {}),
        title: ownToolTitle(definition),
        inputSchema: definition?.parameters,
        sensitiveArguments: definition?.sensitiveArguments,
      },
    );
    if (refusal) return { refusal };
    throwIfRunCancelled(context);
    return { input: args, policy, catalogApproval, prepared };
  };

  if (shouldProbeFrameworkRemoteSource(options, toolName, toolsConfig, configuredEntry)) {
    const remoteSourceResult = await executeRemoteToolFromSources(
      toolName,
      input,
      context,
      allowedRemoteToolNames,
      remoteToolSources,
      sourceIntegrationPolicy,
      { selectedSource, catalogRefresh, platformToolSwitchedOff, approve: askRemoteRules },
    );
    if (remoteSourceResult.handled) {
      return remoteSourceResult.result;
    }
  }

  const configuredTool = resolveConfiguredTool(toolsConfig, toolName, context, {
    allowIntegrationStyleConcreteTools: options?.strictConfiguredToolsOnly,
  });
  if (configuredTool) {
    return await executeLocalWrapper(
      toolName,
      configuredTool,
      input,
      context,
      remoteToolSources,
      sourceIntegrationPolicy,
      localRulePolicy(configuredTool),
    );
  }

  if (options?.strictConfiguredToolsOnly) {
    throw new Error(`Tool "${toolName}" is not available in request-scoped replacement tools`);
  }

  // Try local registry first. Owned tools are only executable by their
  // owning agent (context.agentId is stamped by the runtime); invisible tools
  // fall through and surface as "not found" via executeTool.
  const registryTool = toolRegistry.get(toolName);
  if (registryTool && isToolVisibleTo(registryTool, context)) {
    return await executeLocalWrapper(
      toolName,
      registryTool,
      input,
      context,
      remoteToolSources,
      sourceIntegrationPolicy,
      localRulePolicy(registryTool),
    );
  }

  const remoteSourceResult = await executeRemoteToolFromSources(
    toolName,
    input,
    context,
    allowedRemoteToolNames,
    remoteToolSources,
    sourceIntegrationPolicy,
    { selectedSource, catalogRefresh, platformToolSwitchedOff, approve: askRemoteRules },
  );
  if (remoteSourceResult.handled) {
    return remoteSourceResult.result;
  }

  // Route canonical integration tools to the project-scoped API executor.
  if (isRemoteIntegrationTool(toolName)) {
    assertIntegrationToolAllowed(toolName, allowedRemoteToolNames);
    const approval = await askRemoteRules?.(undefined);
    if (approval && "refusal" in approval) return approval.refusal;
    const integrationInput = approval ? approval.input : input;
    const send = () =>
      runRemoteIntegrationToolForAgent(
        toolName,
        integrationInput,
        context,
        undefined,
        approval?.catalogApproval,
      );
    return await runConfirmed(
      toolName,
      approval !== undefined,
      context,
      () => dispatchWithTerminalRunControl(context, send),
    );
  }

  return await dispatchWithTerminalRunControl(context, () => executeTool(toolName, input, context));
}

function assertConfiguredRemoteToolAllowed(
  configuredRemoteToolName: string | undefined,
  allowedRemoteToolNames: string[] | undefined,
): void {
  if (
    configuredRemoteToolName !== undefined &&
    !isRemoteToolAllowed(configuredRemoteToolName, allowedRemoteToolNames)
  ) {
    throw PERMISSION_DENIED.create({
      detail: `Tool "${configuredRemoteToolName}" is not allowed for this run`,
    });
  }
}

function shouldProbeFrameworkRemoteSource(
  options: { frameworkLocalTools?: Record<string, Tool> } | undefined,
  toolName: string,
  toolsConfig: ConfiguredTools,
  configuredEntry: ToolConfigEntry | undefined,
): boolean {
  const frameworkLocalTool = options?.frameworkLocalTools?.[toolName];
  return frameworkLocalTool !== undefined && (toolsConfig === true || configuredEntry === true);
}

function assertIntegrationToolAllowed(
  toolName: string,
  allowedRemoteToolNames: string[] | undefined,
): void {
  if (allowedRemoteToolNames && !intrinsicIncludes(allowedRemoteToolNames, toolName)) {
    throw PERMISSION_DENIED.create({ detail: `Tool "${toolName}" is not allowed for this run` });
  }
}

function logToolDefinition(name: string, def: ToolDefinition): void {
  if (!isLogLevelEnabled(LogLevel.DEBUG)) return;
  logger.debug(
    `[AGENT] Tool definition for "${name}":`,
    privateJsonStringify(def, null, 2),
  );
}

function addToolDefinition(
  tools: ToolDefinition[],
  name: string,
  tool: Tool,
): void {
  // Each model step rebuilds the catalog here; refresh skill loader authority
  // explicitly rather than relying on a schema getter surviving every wrapper.
  refreshFrameworkSkillLoaderAuthority(tool);
  const def = toolToProviderDefinition(inheritDirectToolIdentity(tool, { ...tool, id: name }));
  if (hasTrustedHostToolProvenance(tool)) {
    markTrustedPlatformPolicyToolDefinition(def);
  }
  inheritRuntimeProviderSchemaHiddenTool(tool, def);
  logToolDefinition(name, def);
  intrinsicReflectApply(intrinsicArrayPush, tools, [def]);
}

function hasToolDefinitionName(tools: readonly ToolDefinition[], name: string): boolean {
  for (let index = 0; index < tools.length; index++) {
    if (tools[index]?.name === name) return true;
  }
  return false;
}

/**
 * Merge forwarded integration tool definitions into the remote defs array.
 * Forwarded definitions are provided by the API when the runtime cannot
 * fetch them directly (e.g., the runtime token lacks user auth).
 * Only appends definitions not already present in the array.
 */
function appendForwardedToolDefinitions(
  remoteDefs: ToolDefinition[],
  forwarded: ToolDefinition[] | undefined,
  allowedNames: string[] | undefined,
): void {
  if (!forwarded?.length) return;
  const existing = createPrivateSet(mapPrivateArray(remoteDefs, (def) => def.name));
  for (const def of forwarded) {
    if (existing.has(def.name)) continue;
    if (allowedNames && !intrinsicIncludes(allowedNames, def.name)) continue;
    intrinsicReflectApply(intrinsicArrayPush, remoteDefs, [def]);
    existing.add(def.name);
  }
}

function isUnavailableOptionalRemoteTool(
  toolName: string,
  names: readonly string[] | undefined,
  prefixes: readonly string[] | undefined,
): boolean {
  if (names !== undefined && intrinsicIncludes(names, toolName)) return true;
  for (let index = 0; index < (prefixes?.length ?? 0); index++) {
    const prefix = prefixes?.[index];
    if (prefix !== undefined && intrinsicStartsWith(toolName, prefix)) return true;
  }
  return false;
}

interface SourceDefinitions {
  /** Everything the source listed, before the ceiling and de-duplication. */
  readonly listed: readonly ToolDefinition[];
  /** What the source added to the run's catalog. */
  readonly contributed: readonly ToolDefinition[];
}

/**
 * Tools of the agent's own third-party MCP servers that its authored `tools` map does not select.
 *
 * Configuring a server selects its tools: each server's `toolPolicy` limits what it exposes, and
 * the host's remote-tool ceiling still applies. When the authored map selects at least one tool a
 * server lists, that server stays limited to the selected tools, and an authored `false` stays
 * excluded. The selection is the authored one, never a run's merged or allowlisted map, so a
 * hosted run cannot widen it. Project integrations and inherited sources are never added this way.
 */
function selectDefaultExposedMcpToolDefinitions(
  selection: RuntimeDefaultExposedMcpSelection | undefined,
  definitionsBySource: ReadonlyMap<RemoteToolSource, SourceDefinitions>,
  callerAgentId: string | undefined,
): ToolDefinition[] {
  const selected: ToolDefinition[] = [];
  if (selection === undefined || selection.selectsEveryTool) return selected;
  for (let index = 0; index < selection.sources.length; index++) {
    if (!intrinsicHasOwn(selection.sources, index)) continue;
    const definitions = definitionsBySource.get(selection.sources[index]!);
    if (definitions === undefined) continue;
    let selectedByName = false;
    for (let listedIndex = 0; listedIndex < definitions.listed.length; listedIndex++) {
      if (!intrinsicHasOwn(definitions.listed, listedIndex)) continue;
      if (selection.selectedToolNames.has(definitions.listed[listedIndex]!.name)) {
        selectedByName = true;
      }
    }
    if (selectedByName) continue;
    for (const definition of definitions.contributed) {
      if (selection.deniedToolNames.has(definition.name)) continue;
      // Execution resolves a registry tool before remote sources, so a colliding
      // name would run that tool instead of the advertised server tool.
      if (resolveVisibleRegistryTool(definition.name, callerAgentId)) continue;
      intrinsicReflectApply(intrinsicArrayPush, selected, [definition]);
    }
  }
  return selected;
}

async function getDefaultExposedMcpToolDefinitions(
  options: Parameters<typeof getAvailableTools>[1],
): Promise<ToolDefinition[]> {
  if (options?.strictConfiguredToolsOnly === true) return [];
  const selection = getRuntimeDefaultExposedMcpSelection(options?.remoteToolSources);
  if (selection === undefined || selection.selectsEveryTool) return [];
  const definitionsBySource = createPrivateMap<RemoteToolSource, SourceDefinitions>();
  await getRemoteToolDefinitions({
    includeIntegrationTools: false,
    allowedRemoteToolNames: options?.allowedRemoteToolNames,
    remoteToolSources: [...selection.sources],
    remoteToolContext: options?.remoteToolContext,
    onSourceDefinitions: (source, definitions) => definitionsBySource.set(source, definitions),
  });
  const definitions = selectDefaultExposedMcpToolDefinitions(
    selection,
    definitionsBySource,
    options?.callerAgentId,
  );
  const sourceIntegrationPolicy = options?.sourceIntegrationPolicy ??
    { schemaVersion: 1, mode: "unrestricted" } as const;
  for (const definition of definitions) logToolDefinition(definition.name, definition);
  return filterToolDefinitions(
    definitions,
    (definition) =>
      isAllowedBySourcePolicy(definition.name, sourceIntegrationPolicy, undefined, definitions),
  );
}

/**
 * Get available tools based on agent configuration.
 * When tools === true, loads all tools from registry.
 * Otherwise loads specific tools from config.
 *
 * @param toolsConfig - Agent tools configuration
 * @param options.includeSkillTools - When true, include skill tools for `tools: true` agents
 */
export async function getAvailableTools(
  toolsConfig: ConfiguredTools,
  options?: {
    includeSkillTools?: boolean;
    includeIntegrationTools?: boolean;
    allowedRemoteToolNames?: string[];
    forwardedRemoteToolDefinitions?: ToolDefinition[];
    remoteToolSources?: RemoteToolSource[];
    remoteToolContext?: ToolExecutionContext;
    unavailableOptionalRemoteToolNames?: string[];
    unavailableOptionalRemoteToolPrefixes?: string[];
    onIntegrationToolDiscovery?: (result: RemoteIntegrationToolDiscoveryResult) => void;
    sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
    strictConfiguredToolsOnly?: boolean;
    frameworkLocalTools?: Record<string, Tool>;
    includeProviderSchemaHiddenTools?: boolean;
    /** Calling agent id for owner-aware tool visibility. */
    callerAgentId?: string;
  },
): Promise<ToolDefinition[]> {
  if (toolsConfig === undefined) return await getDefaultExposedMcpToolDefinitions(options);
  if (!toolsConfig) return [];
  const sourceIntegrationPolicy = options?.sourceIntegrationPolicy ??
    { schemaVersion: 1, mode: "unrestricted" } as const;
  const strictConfiguredToolsOnly = options?.strictConfiguredToolsOnly === true;

  if (toolsConfig === true) {
    const allTools = toolRegistry.getAll();
    logger.debug(`Loading all ${allTools.size} tools from registry`);

    const frameworkLocalTools = options?.frameworkLocalTools;
    const frameworkLocalToolNames = createPrivateSet(
      frameworkLocalTools === undefined ? [] : Object.keys(frameworkLocalTools),
    );
    const visibleTools = Array.from(allTools.entries()).filter(([name, tool]) =>
      !frameworkLocalToolNames.has(name) &&
      isToolVisibleTo(tool, { agentId: options?.callerAgentId })
    );
    const tools = visibleTools.map(([name, tool]) => {
      refreshFrameworkSkillLoaderAuthority(tool);
      const def = toolToProviderDefinition(tool);
      if (hasTrustedHostToolProvenance(tool)) {
        markTrustedPlatformPolicyToolDefinition(def);
      }
      logToolDefinition(name, def);
      return def;
    }).filter((def) => {
      // Exclude skill tools unless explicitly included
      return !(isSkillInfrastructureToolId(def.name) && !options?.includeSkillTools);
    });

    if (!strictConfiguredToolsOnly) {
      // Append remote integration tools (per-request, project-scoped)
      const remoteDefs = await getRemoteToolDefinitions(options);
      appendForwardedToolDefinitions(
        remoteDefs,
        options?.forwardedRemoteToolDefinitions,
        options?.allowedRemoteToolNames,
      );
      for (const def of remoteDefs) {
        logToolDefinition(def.name, def);
      }
      intrinsicReflectApply(intrinsicArrayPush, tools, remoteDefs);
    }

    return filterToolDefinitions(tools, (definition) =>
      isAllowedBySourcePolicy(
        definition.name,
        sourceIntegrationPolicy,
        resolveVisibleRegistryTool(definition.name, options?.callerAgentId),
        tools,
      ));
  }

  const tools: ToolDefinition[] = [];
  // Only raw platform discovery proves that a platform integration is connected.
  const discoveredIntegrationToolNames = createPrivateSet<string>();
  let integrationDiscovery: RemoteIntegrationToolDiscoveryResult | undefined;
  let integrationCatalogDiscovered = false;
  let sourceListFailed = false;
  let childCatalogFailure: { status?: number } | undefined;
  const definitionsBySource = createPrivateMap<RemoteToolSource, SourceDefinitions>();
  const remoteDefs = strictConfiguredToolsOnly ? [] : await getRemoteToolDefinitions({
    onSourceListFailure: (source, error) => {
      sourceListFailed = true;
      if (isDelegatedPlatformSource(source)) {
        childCatalogFailure = { status: remoteMcpHttpStatus(error) };
      }
    },
    onSourceDefinitions: (source, definitions) => definitionsBySource.set(source, definitions),
    discoveredIntegrationToolNames,
    onIntegrationCatalogDiscovered: () => {
      integrationCatalogDiscovered = true;
    },
    includeIntegrationTools: options?.includeIntegrationTools,
    allowedRemoteToolNames: options?.allowedRemoteToolNames,
    remoteToolSources: options?.remoteToolSources,
    remoteToolContext: options?.remoteToolContext,
    onIntegrationToolDiscovery: (result) => {
      integrationDiscovery = result;
      options?.onIntegrationToolDiscovery?.(result);
    },
  });
  if (!strictConfiguredToolsOnly) {
    appendForwardedToolDefinitions(
      remoteDefs,
      options?.forwardedRemoteToolDefinitions,
      options?.allowedRemoteToolNames,
    );
  }
  const remoteToolNames = createPrivateSet(mapPrivateArray(remoteDefs, (def) => def.name));
  const trustedPlatformRemoteToolNames = createPrivateSet<string>();
  forEachPrivateArray(remoteDefs, (def) => {
    if (trustedPlatformDefinitions.get(def) === true) trustedPlatformRemoteToolNames.add(def.name);
  });
  const explicitlyRequestedRemoteToolNames = createPrivateSet<string>();
  const unresolvedConfiguredToolNames: string[] = [];
  const unloadablePlatformToolNames: string[] = [];
  // A run with no trusted platform source (a deployed or local app without a
  // platform credential) cannot load any `veryfront__*` reference. A run that has
  // one normally narrows to its authorized catalog. An admitted delegate must
  // report missing required tools before calling its model.
  let hasPlatformToolSource = false;
  let hasChildCatalog = false;
  const runRemoteToolSources = options?.remoteToolSources ?? [];
  for (let index = 0; index < runRemoteToolSources.length; index++) {
    if (!intrinsicHasOwn(runRemoteToolSources, index)) continue;
    if (hasTrustedPlatformSource(runRemoteToolSources[index]!)) {
      hasPlatformToolSource = true;
      if (isDelegatedPlatformSource(runRemoteToolSources[index]!)) hasChildCatalog = true;
    }
  }
  const configuredAuthorizationToolNames = createPrivateMap<string, string>();

  // A reference stored under either name of a renamed platform tool selects the
  // remote tool listed under the other name. A tool that exists under the stored
  // name, local or remote, always wins.
  // An entry that switches a renamed platform tool off under either name, in
  // either spelling, applies to the tool under both names.
  const isSwitchedOffRenamedTool = (name: string): boolean =>
    isRenamedPlatformToolSwitchedOff(
      name,
      (candidate) => typeof toolsConfig === "object" && toolsConfig[candidate] === false,
    );
  const resolveConfiguredReferenceName = (name: string): string => {
    const renamed = renamedPlatformToolNameCounterpart(name);
    return renamed === undefined || strictConfiguredToolsOnly || remoteToolNames.has(name) ||
        !trustedPlatformRemoteToolNames.has(renamed) || isSwitchedOffRenamedTool(name) ||
        resolveVisibleRegistryTool(name, options?.callerAgentId)
      ? name
      : renamed;
  };
  // A reference to a platform tool that the configuration switches off under
  // the other name of its pair selects nothing.
  const isSwitchedOffPlatformReference = (name: string): boolean =>
    !strictConfiguredToolsOnly && trustedPlatformRemoteToolNames.has(name) &&
    isSwitchedOffRenamedTool(name) && !resolveVisibleRegistryTool(name, options?.callerAgentId);
  // Returns true when the reference falls through to the unconnected
  // integration catalog lookup, the only awaited step of entry processing.
  const addConfiguredRegistryReference = (name: string): boolean => {
    if (strictConfiguredToolsOnly) {
      intrinsicReflectApply(intrinsicArrayPush, unresolvedConfiguredToolNames, [name]);
      return false;
    }

    // Own short name first, then exact id; owned tools of other agents are
    // invisible and fall through to the unresolved diagnostic. Definitions
    // are exposed under the tool's full registry id so execution resolves
    // through the same owner-aware gate.
    const tool = resolveVisibleRegistryTool(name, options?.callerAgentId);
    if (tool) {
      addToolDefinition(tools, tool.id, tool);
      return false;
    }

    if (remoteToolNames.has(name)) {
      explicitlyRequestedRemoteToolNames.add(name);
      return false;
    }

    return !isUnavailableOptionalRemoteTool(
      name,
      options?.unavailableOptionalRemoteToolNames,
      options?.unavailableOptionalRemoteToolPrefixes,
    );
  };
  const addUnconnectedIntegrationReference = (
    name: string,
    unconnectedToolDefinition: ToolDefinition | undefined,
  ): void => {
    if (unconnectedToolDefinition) {
      if (!hasToolDefinitionName(tools, name)) {
        logToolDefinition(name, unconnectedToolDefinition);
        intrinsicReflectApply(intrinsicArrayPush, tools, [unconnectedToolDefinition]);
      }
      return;
    }

    intrinsicReflectApply(intrinsicArrayPush, unresolvedConfiguredToolNames, [name]);
  };
  const addConfiguredConcreteTool = (
    name: string,
    entry: Tool,
    configuredRemoteToolName: string | undefined,
    authorizationToolName: string,
  ): void => {
    const providerSchemaHidden = isRuntimeProviderSchemaHiddenTool(entry);
    if (providerSchemaHidden && !hasTrustedHostToolProvenance(entry)) {
      return;
    }
    if (
      configuredRemoteToolName !== undefined &&
      !isRemoteToolAllowed(configuredRemoteToolName, options?.allowedRemoteToolNames)
    ) {
      return;
    }
    if (
      !strictConfiguredToolsOnly && configuredRemoteToolName === undefined &&
      !hasTrustedHostToolProvenance(entry)
    ) {
      assertLocalToolId(name);
      assertLocalToolId(entry.id);
    }
    configuredAuthorizationToolNames.set(name, authorizationToolName);
    if (providerSchemaHidden && options?.includeProviderSchemaHiddenTools !== true) {
      return;
    }
    addToolDefinition(tools, name, entry);
  };
  // Returns true when the entry still needs the unconnected integration catalog lookup.
  const processConfiguredEntry = (configuredEntry: [string, ToolConfigEntry]): boolean => {
    const entry = configuredEntry[1];
    const name = entry === true
      ? resolveConfiguredReferenceName(configuredEntry[0])
      : configuredEntry[0];
    const configuredRemoteToolName = getConfiguredRemoteToolName(entry);
    const authorizationToolName = getConfiguredToolAuthorizationName(name, entry);
    if (
      sourceIntegrationPolicy &&
      !isAllowedBySourcePolicy(
        authorizationToolName,
        sourceIntegrationPolicy,
        entry === true ? resolveVisibleRegistryTool(name, options?.callerAgentId) : entry,
        remoteDefs,
        strictConfiguredToolsOnly,
      )
    ) {
      if (
        entry === true && !strictConfiguredToolsOnly &&
        (!hasPlatformToolSource || hasChildCatalog) &&
        !trustedPlatformRemoteToolNames.has(name) &&
        isReservedPlatformToolName(name) && !isSwitchedOffRenamedTool(name) &&
        !resolveVisibleRegistryTool(name, options?.callerAgentId) &&
        !isUnavailableOptionalRemoteTool(
          name,
          options?.unavailableOptionalRemoteToolNames,
          options?.unavailableOptionalRemoteToolPrefixes,
        )
      ) {
        intrinsicReflectApply(intrinsicArrayPush, unloadablePlatformToolNames, [name]);
      }
      return false;
    }

    if (entry === true) {
      return !isSwitchedOffPlatformReference(name) && addConfiguredRegistryReference(name);
    }

    if (
      entry && typeof entry === "object" &&
      // A trusted host binding of a switched-off renamed platform tool stays off.
      !(hasTrustedHostToolProvenance(entry) && isSwitchedOffRenamedTool(name))
    ) {
      addConfiguredConcreteTool(name, entry, configuredRemoteToolName, authorizationToolName);
    }
    return false;
  };

  const appendRequestedRemoteDefinitions = (): void => {
    // Explicit-object configs should only expose remote definitions that were
    // explicitly requested, except for the internal runtime path that expands
    // `tools: true` into an explicit local-tool map and passes the remote allowlist.
    const remoteDefsToAppend: ToolDefinition[] = [];
    for (let index = 0; index < remoteDefs.length; index++) {
      const definition = remoteDefs[index];
      if (definition === undefined) continue;
      const allowed = explicitlyRequestedRemoteToolNames.size > 0
        ? explicitlyRequestedRemoteToolNames.has(definition.name)
        : options?.allowedRemoteToolNames !== undefined &&
          includesRemoteToolName(
            options.allowedRemoteToolNames,
            definition.name,
            trustedPlatformDefinitions.get(definition) === true,
          );
      // An entry that switches a renamed platform tool off holds here too: no
      // selection and no ceiling entry for either name exposes the tool.
      if (
        allowed &&
        !(trustedPlatformDefinitions.get(definition) === true &&
          isSwitchedOffRenamedTool(definition.name))
      ) remoteDefsToAppend[remoteDefsToAppend.length] = definition;
    }

    for (let index = 0; index < remoteDefsToAppend.length; index++) {
      const def = remoteDefsToAppend[index];
      if (def === undefined) continue;
      // Skip if already present (e.g., explicitly configured by name)
      if (!hasToolDefinitionName(tools, def.name)) {
        logToolDefinition(def.name, def);
        intrinsicReflectApply(intrinsicArrayPush, tools, [def]);
      }
    }
  };

  const configuredEntries = intrinsicReflectApply(intrinsicObjectEntries, Object, [
    toolsConfig,
  ]) as Array<[string, (typeof toolsConfig)[string]]>;
  for (let index = 0; index < configuredEntries.length; index++) {
    const configuredEntry = configuredEntries[index];
    if (configuredEntry === undefined) continue;
    if (!processConfiguredEntry(configuredEntry)) continue;

    // Discovery lists only connected integrations. A declared catalog tool of an
    // unconnected one is exposed so the call returns the API's connect result.
    const name = configuredEntry[0];
    const unconnectedToolDefinition = sourceListFailed
      ? undefined
      : await getUnconnectedIntegrationToolDefinition(
        name,
        discoveredIntegrationToolNames,
        integrationDiscovery,
        integrationCatalogDiscovered,
        options?.allowedRemoteToolNames,
      );
    addUnconnectedIntegrationReference(name, unconnectedToolDefinition);
  }

  appendRequestedRemoteDefinitions();

  if (!strictConfiguredToolsOnly) {
    const defaultExposedDefinitions = selectDefaultExposedMcpToolDefinitions(
      getRuntimeDefaultExposedMcpSelection(options?.remoteToolSources),
      definitionsBySource,
      options?.callerAgentId,
    );
    for (const definition of defaultExposedDefinitions) {
      if (hasToolDefinitionName(tools, definition.name)) continue;
      logToolDefinition(definition.name, definition);
      intrinsicReflectApply(intrinsicArrayPush, tools, [definition]);
    }
  }

  if (unloadablePlatformToolNames.length > 0) {
    if (hasChildCatalog) {
      const status = childCatalogFailure?.status;
      const reason = childCatalogErrorReason(childCatalogFailure);
      const code = status === undefined ? "" : ` (HTTP ${status})`;
      throw toError(createError({
        type: "agent",
        message: `The Veryfront platform tool catalog ${reason}${code}. Unavailable tools: ${
          unloadablePlatformToolNames.join(", ")
        }.`,
      }));
    }
    throwUnloadablePlatformToolsError(unloadablePlatformToolNames);
  }

  if (unresolvedConfiguredToolNames.length > 0) {
    // Enumerate only tools visible to the caller — never another agent's
    // owned tool ids (error-message leak guard).
    const visibleLocalToolNames = Array.from(toolRegistry.getAll().entries())
      .filter(([, tool]) => isToolVisibleTo(tool, { agentId: options?.callerAgentId }))
      .map(([name]) => name);
    throwUnknownConfiguredToolsError(
      unresolvedConfiguredToolNames,
      visibleLocalToolNames,
      remoteToolNames,
      classifyRegisteredMcpServerToolCatalog(integrationDiscovery, integrationCatalogDiscovered),
    );
  }

  return filterToolDefinitions(tools, (definition) =>
    isAllowedBySourcePolicy(
      configuredAuthorizationToolNames.get(definition.name) ?? definition.name,
      sourceIntegrationPolicy,
      toolsConfig[definition.name] === true
        ? resolveVisibleRegistryTool(definition.name, options?.callerAgentId)
        : toolsConfig[definition.name],
      remoteDefs,
      strictConfiguredToolsOnly,
    ));
}
